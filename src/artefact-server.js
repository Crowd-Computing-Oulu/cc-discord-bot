// Static HTTP server for published artefacts. Serves ONLY files resolved by
// resolveArtefactFile() (inside artefacts/apps/<slug>/), read-only, with strict
// security headers, no cookies and no directory listings. Runs on its own port
// so artefact pages never share an origin with the email webhook.
import express from 'express';
import fs from 'fs';
import {
  ARTEFACT_PORT, ARTEFACT_BASE_URL, SLUG_PLACEHOLDER, URL_PATH_PREFIX, SECURITY_HEADERS,
} from './artefact-config.js';
import { ArtefactError, InvalidPathError, ArtefactNotFoundError, InvalidInputError, DisallowedExtensionError } from './artefact-errors.js';
import { resolveArtefactFile } from './artefacts.js';
import { mimeTypeFor } from './artefact-content.js';

const HTTP_OK = 200;
const HTTP_REDIRECT = 301;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_SERVER_ERROR = 500;
const ALLOWED_METHODS = ['GET', 'HEAD'];
const PATH_ROUTE = new RegExp(`^${URL_PATH_PREFIX}/([^/]+)(/.*)?$`);

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// In subdomain mode (ARTEFACT_BASE_URL like https://{slug}.apps.example.com)
// the slug is the first label of the Host header; otherwise null.
export function slugFromHost(hostHeader, baseUrl = ARTEFACT_BASE_URL) {
  if (!baseUrl.includes(SLUG_PLACEHOLDER) || !hostHeader) return null;
  const templateHost = baseUrl.replace(/^https?:\/\//, '').split('/')[0];
  const hostPattern = new RegExp(`^${escapeRegExp(templateHost).replace(escapeRegExp(SLUG_PLACEHOLDER), '([^.]+)')}$`);
  const match = hostPattern.exec(hostHeader.toLowerCase());
  return match ? match[1] : null;
}

// Pure routing: raw (still percent-encoded) request path + Host header ->
// { slug, rawPath, redirectTo } or null when the URL is not an artefact URL.
export function routeRequest(urlPath, hostHeader, baseUrl = ARTEFACT_BASE_URL) {
  const hostSlug = slugFromHost(hostHeader, baseUrl);
  if (hostSlug) return { slug: hostSlug, rawPath: urlPath.replace(/^\//, '') };
  const match = PATH_ROUTE.exec(urlPath);
  if (!match) return null;
  const [, slug, rest] = match;
  if (rest === undefined) return { slug, redirectTo: `${URL_PATH_PREFIX}/${slug}/` };   // keeps relative URLs inside the app working
  return { slug, rawPath: rest.slice(1) };
}

function statusForError(error) {
  if (error instanceof InvalidInputError || error instanceof InvalidPathError) return HTTP_BAD_REQUEST;
  if (error instanceof ArtefactNotFoundError || error instanceof DisallowedExtensionError) return HTTP_NOT_FOUND;
  return HTTP_SERVER_ERROR;
}

function sendError(res, status, message) {
  res.status(status).set('X-Content-Type-Options', 'nosniff').type('text/plain').send(message);
}

function serveFile(req, res, filePath) {
  const { size } = fs.statSync(filePath);
  res.status(HTTP_OK).set({ ...SECURITY_HEADERS, 'Content-Type': mimeTypeFor(filePath), 'Content-Length': size });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(filePath);
  stream.on('error', error => {
    console.error(`Artefact stream error for ${filePath}: ${error.message}`);
    res.destroy(error);
  });
  stream.pipe(res);
}

export function createArtefactApp(baseUrl = ARTEFACT_BASE_URL) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res) => {
    if (!ALLOWED_METHODS.includes(req.method)) {
      res.set('Allow', ALLOWED_METHODS.join(', '));
      return sendError(res, HTTP_METHOD_NOT_ALLOWED, 'Method not allowed');
    }
    const route = routeRequest(req.path, req.headers.host, baseUrl);
    if (!route) return sendError(res, HTTP_NOT_FOUND, 'Not found');
    if (route.redirectTo) return res.redirect(HTTP_REDIRECT, route.redirectTo);
    try {
      const requestPath = decodeURIComponent(route.rawPath);
      serveFile(req, res, resolveArtefactFile(route.slug, requestPath));
    } catch (error) {
      if (error instanceof URIError) return sendError(res, HTTP_BAD_REQUEST, 'Malformed URL encoding');
      if (!(error instanceof ArtefactError)) throw error;
      sendError(res, statusForError(error), error instanceof ArtefactNotFoundError || error instanceof DisallowedExtensionError ? 'Not found' : error.message);
    }
  });
  // Unexpected failures: log server-side, never leak stack traces or paths.
  app.use((error, req, res, _next) => {
    console.error(`Artefact server error on ${req.method} ${req.path}: ${error.stack}`);
    sendError(res, HTTP_SERVER_ERROR, 'Internal server error');
  });
  return app;
}

export function startArtefactServer(port = ARTEFACT_PORT) {
  const server = createArtefactApp().listen(port, () => {
    console.log(`Artefact server listening on port ${port}, public base URL ${ARTEFACT_BASE_URL}`);
  });
  server.on('error', error => console.error(`Artefact server failed on port ${port}: ${error.code || error.message}`));
  return server;
}
