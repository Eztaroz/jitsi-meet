/**
 * What the coordinator service's HTTP routes share: errors answered with a status, JSON in and out.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

const MAX_BODY_BYTES = 16 * 1024;

export class HttpError extends Error {
    readonly status: number;

    /**
     * An error answered with an HTTP status.
     *
     * @param {number} status - The HTTP status.
     * @param {string} message - The error message sent to the client.
     */
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/**
 * Sends a JSON response.
 *
 * @param {ServerResponse} res - The response.
 * @param {number} status - The HTTP status.
 * @param {unknown} body - The body.
 * @returns {void}
 */
export function send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}

/** The bodies read already: a body is read once, and what asks for it again, such as an access check, gets the same. */
const BODIES = new WeakMap<IncomingMessage, Promise<unknown>>();

/**
 * Reads a JSON request body. Asked again of the same request, it answers (or refuses) as it did the first time.
 *
 * @param {IncomingMessage} req - The request.
 * @param {number} [maxBytes] - How large a body is read.
 * @returns {Promise<unknown>}
 */
export function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
    let body = BODIES.get(req);

    if (!body) {
        body = readBody(req, maxBytes);
        BODIES.set(req, body);
    }

    return body;
}

/**
 * Reads a JSON request body off the request's stream.
 *
 * @param {IncomingMessage} req - The request.
 * @param {number} maxBytes - How large a body is read.
 * @returns {Promise<unknown>}
 */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;

    for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) {
            throw new HttpError(413, 'request body too large');
        }
        chunks.push(chunk);
    }

    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, 'request body must be JSON');
    }
}

/**
 * Decodes one segment of a request path.
 *
 * @param {string|undefined} segment - The segment, as matched in the path.
 * @returns {string} The decoded segment.
 * @throws {HttpError} 400 when it is not valid percent-encoding, rather than the `URIError` a plain decode throws.
 */
export function safeDecode(segment: string | undefined): string {
    try {
        return decodeURIComponent(segment ?? '');
    } catch {
        throw new HttpError(400, 'the path is not valid percent-encoding');
    }
}
