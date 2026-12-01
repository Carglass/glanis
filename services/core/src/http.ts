import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { CoreError, GlanisCoreNode } from './core.js';

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new CoreError(400, 'Invalid JSON body');
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function matchPath(
  pathname: string,
  pattern: string,
): Record<string, string> | null {
  const pathParts = pathname.split('/').filter(Boolean);
  const patParts = pattern.split('/').filter(Boolean);
  if (pathParts.length !== patParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patParts.length; i++) {
    const pat = patParts[i]!;
    const seg = pathParts[i]!;
    if (pat.startsWith(':')) {
      params[pat.slice(1)] = decodeURIComponent(seg);
    } else if (pat !== seg) {
      return null;
    }
  }
  return params;
}

export function createCoreHttpServer(node: GlanisCoreNode): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname;
      let params: Record<string, string> | null;

      // GET /api/node/info
      if (method === 'GET' && pathname === '/api/node/info') {
        return sendJson(res, 200, node.getNodeInfo());
      }

      // GET /api/audit
      if (method === 'GET' && pathname === '/api/audit') {
        return sendJson(res, 200, node.getAuditLog());
      }

      // POST /api/orgs/:orgId/patients
      if (method === 'POST' && (params = matchPath(pathname, '/api/orgs/:orgId/patients'))) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 201, node.registerPatient(params.orgId!, body));
      }

      // POST /api/orgs/:orgId/link
      if (method === 'POST' && (params = matchPath(pathname, '/api/orgs/:orgId/link'))) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 200, node.linkPatient(params.orgId!, body));
      }

      // GET /api/orgs/:orgId/patients/:subject/authored
      if (
        method === 'GET' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/authored'))
      ) {
        return sendJson(res, 200, node.getAuthoredRecords(params.orgId!, params.subject!));
      }

      // POST /api/orgs/:orgId/patients/:subject/drafts
      if (
        method === 'POST' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/drafts'))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 201, node.createDraft(params.orgId!, params.subject!, body));
      }

      // PATCH /api/orgs/:orgId/drafts/:draftId
      if (
        method === 'PATCH' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/drafts/:draftId'))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 200, node.updateDraft(params.orgId!, params.draftId!, body));
      }

      // POST /api/orgs/:orgId/drafts/:draftId/sign-off
      if (
        method === 'POST' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/drafts/:draftId/sign-off'))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 200, node.signOffDraft(params.orgId!, params.draftId!, body));
      }

      // POST /api/orgs/:orgId/records/:versionId/labels
      if (
        method === 'POST' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/records/:versionId/labels'))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 201, node.addClinicianLabel(params.orgId!, params.versionId!, body));
      }

      // POST /api/orgs/:orgId/records/:versionId/entered-in-error
      if (
        method === 'POST' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/records/:versionId/entered-in-error'))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 201, node.markEnteredInError(params.orgId!, params.versionId!, body));
      }

      // POST /api/orgs/:orgId/records/by-record/:recordId/retract-wrong-patient
      if (
        method === 'POST' &&
        (params = matchPath(
          pathname,
          '/api/orgs/:orgId/records/by-record/:recordId/retract-wrong-patient',
        ))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(
          res,
          201,
          node.retractWrongPatient(params.orgId!, params.recordId!, body),
        );
      }

      // PUT /api/orgs/:orgId/patients/:subject/manifest
      if (
        method === 'PUT' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/manifest'))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 200, node.publishManifest(params.orgId!, params.subject!, body));
      }

      // GET /api/orgs/:orgId/patients/:subject/manifest
      if (
        method === 'GET' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/manifest'))
      ) {
        const clinicianId = url.searchParams.get('clinicianId') ?? undefined;
        return sendJson(res, 200, node.getManifest(params.orgId!, params.subject!, clinicianId));
      }

      // POST /api/orgs/:orgId/patients/:subject/requests
      if (
        method === 'POST' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/requests'))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 201, node.createAccessRequest(params.orgId!, params.subject!, body));
      }

      // GET /api/orgs/:orgId/patients/:subject/requests
      if (
        method === 'GET' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/requests'))
      ) {
        return sendJson(res, 200, node.getAccessRequests(params.orgId!, params.subject!));
      }

      // POST /api/orgs/:orgId/patients/:subject/requests/:requestId/decline
      if (
        method === 'POST' &&
        (params = matchPath(
          pathname,
          '/api/orgs/:orgId/patients/:subject/requests/:requestId/decline',
        ))
      ) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(
          res,
          200,
          node.declineAccessRequest(params.orgId!, params.subject!, params.requestId!, body),
        );
      }

      // POST /api/orgs/:orgId/grants
      if (method === 'POST' && (params = matchPath(pathname, '/api/orgs/:orgId/grants'))) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 201, node.applyGrant(params.orgId!, body));
      }

      // POST /api/orgs/:orgId/revocations
      if (method === 'POST' && (params = matchPath(pathname, '/api/orgs/:orgId/revocations'))) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 200, node.applyRevocation(params.orgId!, body));
      }

      // GET /api/orgs/:orgId/patients/:subject/grants
      if (
        method === 'GET' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/grants'))
      ) {
        return sendJson(res, 200, node.getGrants(params.orgId!, params.subject!));
      }

      // POST /api/orgs/:orgId/deliveries
      if (method === 'POST' && (params = matchPath(pathname, '/api/orgs/:orgId/deliveries'))) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 200, node.deliverRecords(params.orgId!, body));
      }

      // POST /api/orgs/:orgId/updates
      if (method === 'POST' && (params = matchPath(pathname, '/api/orgs/:orgId/updates'))) {
        const body = (await readJsonBody(req)) as any;
        return sendJson(res, 200, node.pushUpdates(params.orgId!, body));
      }

      // GET /api/orgs/:orgId/patients/:subject/received
      if (
        method === 'GET' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/received'))
      ) {
        const clinicianId = url.searchParams.get('clinicianId');
        if (!clinicianId) {
          throw new CoreError(400, 'clinicianId query parameter is required');
        }
        return sendJson(
          res,
          200,
          node.getReceivedRecords(params.orgId!, params.subject!, clinicianId),
        );
      }

      // POST /api/orgs/:orgId/patients/:subject/received/:versionId/access
      if (
        method === 'POST' &&
        (params = matchPath(
          pathname,
          '/api/orgs/:orgId/patients/:subject/received/:versionId/access',
        ))
      ) {
        const body = (await readJsonBody(req)) as { clinicianId?: string };
        if (!body.clinicianId) {
          throw new CoreError(400, 'clinicianId is required');
        }
        return sendJson(
          res,
          200,
          node.readReceivedRecord(
            params.orgId!,
            params.subject!,
            params.versionId!,
            body.clinicianId,
          ),
        );
      }

      // GET /api/orgs/:orgId/patients/:subject/feed
      if (
        method === 'GET' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/feed'))
      ) {
        const afterCursor = Number(url.searchParams.get('afterCursor') ?? '0');
        return sendJson(
          res,
          200,
          node.pullFeed(params.orgId!, params.subject!, Number.isFinite(afterCursor) ? afterCursor : 0),
        );
      }

      // GET /api/orgs/:orgId/patients/:subject/retention-state
      if (
        method === 'GET' &&
        (params = matchPath(pathname, '/api/orgs/:orgId/patients/:subject/retention-state'))
      ) {
        return sendJson(res, 200, node.getRetentionState(params.orgId!, params.subject!));
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof CoreError) {
        sendJson(res, err.status, { error: err.message, details: err.details });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { error: msg });
      }
    }
  });
}
