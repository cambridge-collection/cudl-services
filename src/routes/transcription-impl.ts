// @ts-nocheck
import express, {Request, RequestHandler, Response, Router} from 'express';
import expressAsyncHandler from 'express-async-handler';
import {PathParams} from 'express-serve-static-core';
import {getReasonPhrase, StatusCodes} from 'http-status-codes';
import mime from 'mime';
import mimeDb from 'mime-db';
import RelateURL from 'relateurl';
import superagent from 'superagent';
import {URL} from 'url';
import {ValueError} from '../errors';
import {
  ensureURL,
  isParent,
  negotiateHtmlResponseType,
  parseHTML,
  rewriteResourceURLs,
  URLRewriter,
} from '../html';
import {appendAdditionalContent} from '../modules/transcription/transcription-amendment';
import {applyDefaults, applyLazyDefaults, validate} from '../util';
import {relativeResolve} from '../uri';
import Omit = jest.Omit;
import {transcriptionCoordsAmendment} from '../modules/transcription/coords/transcription-coords-amendment';

const HTML_TYPE = mime.getType('html');
const XHTML_TYPE = mime.getType('xhtml');
validate(typeof HTML_TYPE === 'string');
validate(typeof XHTML_TYPE === 'string');
const HTML_MEDIA_TYPES = new Set([HTML_TYPE, XHTML_TYPE]);

const DEFAULT_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(
  Object.entries(mimeDb)
    .filter(([type]) => type.startsWith('image/'))
    .flatMap(([, entry]) => entry.extensions || [])
);

export const DEFAULT_RESOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  'css',
  'eot',
  'otf',
  'ttf',
  'woff',
  'woff2',
  'js',
  ...DEFAULT_IMAGE_EXTENSIONS,
]);

export function defaultBaseResourceURL(pathPattern: PathParams) {
  if (typeof pathPattern === 'string' && pathPattern.startsWith('/')) {
    let segments = 0;
    for (let i = 1; i < pathPattern.length; ++i) {
      if (pathPattern[i] === '/') {
        segments++;
      }
    }
    return `${new Array(segments).fill('../').join('')}resources/`;
  }

  throw new ValueError(
    `Unable to generate a default resource URL for pattern: ${pathPattern}`
  );
}

export function delegateToExternalHTML(options: {
  externalBaseURL: URL | string;
  pathPattern: PathParams;
  externalPathGenerator: (req: Request) => string | Promise<string>;
  baseResourceURL?: string;
  resourceExtensions?: Iterable<string>;
  /**
   * If true, a request whose content is not found at the normal path is
   * retried once against the same path nested under an "unreleased/" prefix,
   * to support content which has not yet been publicly released.
   */
  unreleasedFallback?: boolean;
}): RequestHandler[] {
  const {
    externalBaseURL: _externalBaseURL,
    pathPattern,
    externalPathGenerator,
    resourceExtensions: _resourceExtensions,
    baseResourceURL,
    unreleasedFallback,
  } = applyLazyDefaults(options, {
    resourceExtensions: () => DEFAULT_RESOURCE_EXTENSIONS,
    baseResourceURL: () => defaultBaseResourceURL(options.pathPattern),
    unreleasedFallback: () => false,
  });

  const externalBaseURL = new URL(`${_externalBaseURL}`);
  const resourceExtensions = [..._resourceExtensions];
  if (!resourceExtensions.every(ext => /^[a-z0-9]+$/.test(ext))) {
    throw new ValueError(
      `Invalid resourceExtensions: ${resourceExtensions.join(', ')}`
    );
  }
  const resourceContentTypeWhitelist = [
    ...contentTypes(..._resourceExtensions),
    'text/javascript',
  ];
  const resourcePath = `/resources/:path(*.(${resourceExtensions.join('|')}))`;

  const htmlEndpoint = ExternalResourceDelegator.create({
    pathPattern,
    urlGenerator: async req =>
      new URL(await externalPathGenerator(req), externalBaseURL),
    fallbackURLGenerator: unreleasedFallback
      ? async req =>
          new URL(
            `unreleased/${await externalPathGenerator(req)}`,
            externalBaseURL
          )
      : undefined,
    responseHandler: [
      defaultErrorHandler,
      createRestrictedTypeResponseHandler({
        contentTypeWhitelist: HTML_MEDIA_TYPES,
      }),
      createRewriteHTMLResourceURLsResponseHandler(
        createDefaultResourceURLRewriter({
          upstreamRootURL: ensureURL(externalBaseURL),
          baseResourceURL,
        })
      ),
    ],
    responseTransmitter: htmlContentNegotiationResponseTransmitter,
  });

  const resourceEndpoint = ExternalResourceDelegator.create({
    pathPattern: resourcePath,
    urlGenerator: req => new URL(req.params.path, externalBaseURL),
    responseHandler: [
      defaultErrorHandler,
      createRestrictedTypeResponseHandler({
        contentTypeWhitelist: resourceContentTypeWhitelist,
      }),
    ],
  });

  return [htmlEndpoint.getHandler(), resourceEndpoint.getHandler()];
}

interface ExternalResourceDelegatorOptions<T> {
  pathPattern?: PathParams;
  urlGenerator: URLGenerator;
  /**
   * Generates an alternate URL to retry against if the request to the
   * urlGenerator's URL fails with a 404 Not Found response.
   */
  fallbackURLGenerator?: URLGenerator;
  responseHandler?: ResponseHandler<T> | Array<ResponseHandler<T>>;
  responseGenerator: ResponseGenerator<T>;
  responseTransmitter: ResponseTransmitter<T>;
}

function isNotFoundError(e: unknown): boolean {
  const status = (e as {status?: number; response?: {status?: number}})?.status;
  const responseStatus = (e as {response?: {status?: number}})?.response
    ?.status;
  return (
    status === StatusCodes.NOT_FOUND || responseStatus === StatusCodes.NOT_FOUND
  );
}

type ExternalResourceDelegatorCreateOptions<T> = Omit<
  ExternalResourceDelegatorOptions<T>,
  'responseGenerator' | 'responseTransmitter'
> &
  Partial<
    Pick<
      ExternalResourceDelegatorOptions<T>,
      'responseGenerator' | 'responseTransmitter'
    >
  >;

export interface ResponseData {
  url: URL;
  status: number;
  type: string;
  body: Buffer | string;
  isError: boolean;
}

type URLGenerator = (req: Request) => URL | Promise<URL>;
type ResponseGenerator<T> = (url: URL) => T | Promise<T>;
type ResponseHandler<T> = (delegateData: T) => Promise<T | undefined>;
interface ResponseTransmitterOptions<T> {
  delegateData: Promise<T>;
  clientRequest: Request;
  clientResponse: Response;
}
interface ResponseTransmitter<T> {
  (options: ResponseTransmitterOptions<T>): Promise<void>;
}

export class ExternalResourceDelegator<T> {
  private readonly pathPattern: PathParams;
  private readonly urlGenerator: URLGenerator;
  private readonly fallbackURLGenerator?: URLGenerator;
  private readonly responseGenerator: ResponseGenerator<T>;
  private readonly responseHandler: Array<ResponseHandler<T>>;
  private readonly responseTransmitter: ResponseTransmitter<T>;

  static readonly DEFAULT_PATH_PATTERN = '/:path(*)';

  constructor(options: ExternalResourceDelegatorOptions<T>) {
    const defaultOptions = applyDefaults(options, {
      pathPattern: ExternalResourceDelegator.DEFAULT_PATH_PATTERN,
      responseHandler: [],
    });
    this.pathPattern = defaultOptions.pathPattern;
    this.urlGenerator = defaultOptions.urlGenerator;
    this.fallbackURLGenerator = options.fallbackURLGenerator;
    this.responseGenerator = defaultOptions.responseGenerator;
    this.responseHandler = Array.isArray(defaultOptions.responseHandler)
      ? Array.from(defaultOptions.responseHandler)
      : [defaultOptions.responseHandler];
    this.responseTransmitter = defaultOptions.responseTransmitter;
  }

  static create(
    options: ExternalResourceDelegatorCreateOptions<
      TransformedResponse<superagent.Response, ResponseData>
    >
  ): ExternalResourceDelegator<
    TransformedResponse<superagent.Response, ResponseData>
  > {
    return new ExternalResourceDelegator<
      TransformedResponse<superagent.Response, ResponseData>
    >({
      pathPattern: options.pathPattern,
      responseHandler: options.responseHandler || [],
      urlGenerator: options.urlGenerator,
      fallbackURLGenerator: options.fallbackURLGenerator,
      responseGenerator:
        options.responseGenerator ||
        superagentResponseGenerator(defaultSuperagentResponseDataGenerator),
      responseTransmitter:
        options.responseTransmitter || defaultSuperagentResponseTransmitter,
    });
  }

  private async fetchDelegatedResponse(req: Request, url: URL): Promise<T> {
    try {
      return await this.responseGenerator(url);
    } catch (e) {
      if (this.fallbackURLGenerator !== undefined && isNotFoundError(e)) {
        return await this.responseGenerator(
          await this.fallbackURLGenerator(req)
        );
      }
      throw e;
    }
  }

  private async handleRequest(req: Request, res: Response): Promise<void> {
    const url = await this.urlGenerator(req);
    try {
      let delegatedResponse = await this.fetchDelegatedResponse(req, url);
      for (const handler of this.responseHandler) {
        const nextResponse = await handler(delegatedResponse);
        if (nextResponse !== undefined) {
          delegatedResponse = nextResponse;
        }
      }
      await this.responseTransmitter({
        delegateData: Promise.resolve(delegatedResponse),
        clientRequest: req,
        clientResponse: res,
      });
    } catch (e) {
      await this.responseTransmitter({
        delegateData: Promise.reject(e),
        clientRequest: req,
        clientResponse: res,
      });
    }
  }

  registerHandler(router: Router): void {
    router.get(
      this.pathPattern,
      expressAsyncHandler(this.handleRequest.bind(this))
    );
  }

  getHandler(): RequestHandler {
    const router = Router();
    this.registerHandler(router);
    return router;
  }
}

export interface TransformedResponse<A, B> {
  originalRes: A;
  currentRes: B;
}

type ResponseDataGenerator<A, B> = (
  url: URL,
  delegateHttpResponse: A
) => B | Promise<B>;

export function superagentResponseGenerator<T>(
  responseDataGenerator: ResponseDataGenerator<superagent.Response, T>
): ResponseGenerator<TransformedResponse<superagent.Response, T>> {
  return async (url: URL) => {
    const delegatedHTTPResponse = await superagent
      .get(url.toString())
      .buffer(true)
      .parse(superagent.parse['application/octet-stream']);
    return {
      originalRes: delegatedHTTPResponse,
      currentRes: await responseDataGenerator(url, delegatedHTTPResponse),
    };
  };
}

function defaultSuperagentResponseDataGenerator(
  url: URL,
  delegateHTTPResponse: superagent.Response
): ResponseData {
  return {
    url,
    status: delegateHTTPResponse.status,
    type: delegateHTTPResponse.type,
    body: delegateHTTPResponse.body as Buffer,
    isError: false,
  };
}

const defaultSuperagentResponseTransmitter: ResponseTransmitter<
  TransformedResponse<superagent.Response, ResponseData>
> = async ({delegateData, clientResponse}) => {
  const {status, type, body} = (await delegateData).currentRes;
  clientResponse.status(status).type(type).send(body);
};

const htmlContentNegotiationResponseTransmitter: ResponseTransmitter<
  TransformedResponse<superagent.Response, ResponseData>
> = async ({delegateData, clientRequest, clientResponse}) => {
  const {status, type, body} = (await delegateData).currentRes;
  if (!HTML_MEDIA_TYPES.has(type)) {
    clientResponse.status(status).type(type).send(body);
  } else {
    const {html, contentType} = negotiateHtmlResponseType(clientRequest)(
      body.toString()
    );
    clientResponse.status(status).type(contentType).send(html);
  }
};

type DefaultResponseHandler = ResponseHandler<
  TransformedResponse<superagent.Response, ResponseData>
>;

export const defaultErrorHandler: ResponseHandler<
  TransformedResponse<superagent.Response, ResponseData>
> = async ({originalRes, currentRes}) => {
  let newStatus;
  if (originalRes.status === StatusCodes.NOT_FOUND) {
    newStatus = StatusCodes.NOT_FOUND;
  } else if (originalRes.serverError) {
    newStatus = StatusCodes.BAD_GATEWAY;
  }

  if (newStatus !== undefined) {
    return {
      originalRes,
      currentRes: {
        url: currentRes.url,
        status: newStatus,
        type: 'text/html',
        body: getReasonPhrase(newStatus),
        isError: true,
      },
    };
  }
  return {originalRes, currentRes};
};

function ignoreErrorResponses(
  responseHandler: DefaultResponseHandler
): DefaultResponseHandler {
  return async ({originalRes, currentRes}) => {
    if (currentRes.isError) {
      return;
    }
    return responseHandler({originalRes, currentRes});
  };
}

export function createRewriteHTMLResourceURLsResponseHandler(
  urlRewriter?: URLRewriter
): DefaultResponseHandler {
  const _urlRewriter = urlRewriter || createDefaultResourceURLRewriter();

  return ignoreErrorResponses(async ({originalRes, currentRes}) => {
    if (!HTML_MEDIA_TYPES.has(currentRes.type)) {
      throw new Error('currentRes is not an HTML response');
    }

    const dom = parseHTML({
      html: currentRes.body,
      contentType: currentRes.type,
      url: currentRes.url,
    });
    rewriteResourceURLs(dom.window.document, _urlRewriter);

    if (dom.window.document.body.innerHTML.includes('data-points')) {
      appendAdditionalContent(
        dom.window.document,
        transcriptionCoordsAmendment
      );
    }

    return {
      originalRes,
      currentRes: {
        ...currentRes,
        body: dom.serialize(),
      },
    };
  });
}

export function* contentTypes(...extensions: string[]): Iterable<string> {
  for (const extension of extensions) {
    const type = mime.getType(extension);
    if (typeof type !== 'string') {
      console.log(`content-type not known for extension: ${extension}`);

      // throw new ValueError(
      //   `content-type not known for extension: ${extension}`
      // );
    }
    yield type || 'string';
  }
}

export function createRestrictedTypeResponseHandler(options: {
  contentTypeWhitelist: Iterable<string>;
}): DefaultResponseHandler {
  const permittedTypes = new Set(options.contentTypeWhitelist);
  return ignoreErrorResponses(async ({originalRes, currentRes}) => {
    if (!permittedTypes.has(currentRes.type)) {
      return {
        originalRes,
        currentRes: {
          url: currentRes.url,
          status: StatusCodes.BAD_GATEWAY,
          type: 'text/html',
          body: `${getReasonPhrase(
            StatusCodes.BAD_GATEWAY
          )}: Unexpected response from upstream server`,
          isError: true,
        },
      };
    }
    return undefined;
  });
}

const URL_REWRITE_ELEMENT_WHITELIST = new Set([
  'audio',
  'embed',
  'iframe',
  'img',
  'input',
  'link',
  'script',
  'source',
  'track',
  'video',
]);

export function createDefaultResourceURLRewriter(options?: {
  upstreamRootURL?: URL;
  baseResourceURL?: string;
}): URLRewriter {
  const {baseResourceURL} = applyDefaults(
    {baseResourceURL: options?.baseResourceURL},
    {
      baseResourceURL: 'resources/',
    }
  );
  return ({baseURL, resolvedURL, context: {elementName}}) => {
    if (!URL_REWRITE_ELEMENT_WHITELIST.has(elementName)) {
      return;
    }
    if (
      options?.upstreamRootURL &&
      !isParent(options.upstreamRootURL, baseURL)
    ) {
      throw new ValueError('upstreamRootURL is not a parent of baseURL');
    }
    const upstreamRoot = options?.upstreamRootURL
      ? String(options?.upstreamRootURL)
      : new URL(resolvedURL).origin;

    if (!isParent(upstreamRoot, resolvedURL)) {
      return undefined;
    }

    const rootRelativeResourceURL = RelateURL.relate(
      upstreamRoot,
      resolvedURL,
      {output: RelateURL.PATH_RELATIVE}
    );
    return relativeResolve(baseResourceURL, rootRelativeResourceURL);
  };
}

export const overrideAcceptHeaderFromQueryParameterMiddleware: express.Handler =
  (req, res, next) => {
    const overriddenAccept = req.query['Accept'];
    if (typeof overriddenAccept === 'string') {
      req.headers.accept = overriddenAccept;
    }
    next();
  };
