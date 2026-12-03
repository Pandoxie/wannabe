/**
 * HTTP control server for daemon management
 * Provides endpoints for listing sessions, stopping sessions, and daemon shutdown
 */

import fastify from 'fastify';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { logger } from '@/ui/logger';
import { Metadata } from '@/api/types';
import { decodeBase64 } from '@/api/encryption';
import { TrackedSession, SessionEncryptionData } from './types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import type { RestartOutcome } from './restartSessions';
import type { FleetStatus } from './fleet';

export function createDaemonControlServer({
  getChildren,
  stopSession,
  spawnSession,
  restartSessions,
  requestShutdown,
  onHappySessionWebhook,
  onSessionAgentIds,
  getConnectionStatus,
  syncFleet,
  egressCheck,
}: {
  getChildren: () => TrackedSession[];
  stopSession: (sessionId: string) => boolean;
  spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
  restartSessions?: (opts?: { onlyOutdated?: boolean }) => Promise<{ results: RestartOutcome[]; skipped: { sessionId: string; reason: string }[] }>;
  requestShutdown: () => void;
  onHappySessionWebhook: (sessionId: string, metadata: Metadata, encryption?: SessionEncryptionData) => void;
  onSessionAgentIds?: (sessionId: string, pid: number, ids: { claudeSessionId?: string; codexThreadId?: string }) => boolean;
  getConnectionStatus?: () => { machineId: string; cliVersion: string; serverUrl: string; connected: boolean };
  syncFleet?: () => FleetStatus;
  egressCheck?: (body: { sessionId?: string; firstMessage?: boolean; passive?: boolean }) => Promise<unknown>;
}) {
  const controlToken = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${controlToken}`);
  const app = fastify({ logger: false });
  app.addHook('onRequest', async (request, reply) => {
    const provided = Buffer.from(request.headers.authorization ?? '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  });
  app.register(async (app) => {

    // Set up Zod type provider
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();

    typed.post('/status', async () => getConnectionStatus?.() ?? { machineId: null, connected: false });

    // Original Happy: start or stop Fleet Watch to match `happy fleet on/off`.
    typed.post('/fleet', async () => syncFleet ? syncFleet() : { error: 'this daemon does not run Fleet Watch' });

    // Original Happy: the egress guard (egress/egressGuard.ts). Sessions ask before sending
    // to their agent and every few seconds while they work; `happy egress status` reads it.
    typed.post('/egress', async (request) => egressCheck ? egressCheck((request.body ?? {}) as any) : { state: 'off' });

    // Session reports itself after creation
    typed.post('/session-started', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          metadata: z.any(),
          encryption: z.object({
            encryptionKey: z.string(),
            encryptionVariant: z.enum(['legacy', 'dataKey']),
            seq: z.number(),
            metadataVersion: z.number(),
            agentStateVersion: z.number(),
          }).optional()
        }),
        response: {
          200: z.object({
            status: z.literal('ok')
          })
        }
      }
    }, async (request) => {
      const { sessionId, metadata, encryption } = request.body;

      logger.debug(`[CONTROL SERVER] Session started: ${sessionId}`);

      let encryptionData: SessionEncryptionData | undefined;
      if (encryption) {
        encryptionData = {
          encryptionKey: decodeBase64(encryption.encryptionKey),
          encryptionVariant: encryption.encryptionVariant,
          seq: encryption.seq,
          metadataVersion: encryption.metadataVersion,
          agentStateVersion: encryption.agentStateVersion,
        };
      }

      onHappySessionWebhook(sessionId, metadata, encryptionData);

      return { status: 'ok' as const };
    });

    // Original Happy: a session reports its agent's session ID (see
    // onSessionAgentIds in run.ts), so the daemon can resume it without the relay.
    typed.post('/session-agent-id', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          pid: z.number(),
          claudeSessionId: z.string().optional(),
          codexThreadId: z.string().optional(),
        }),
      }
    }, async (request) => {
      const { sessionId, pid, claudeSessionId, codexThreadId } = request.body;
      const recorded = onSessionAgentIds ? onSessionAgentIds(sessionId, pid, { claudeSessionId, codexThreadId }) : false;
      return { status: 'ok' as const, recorded };
    });

    // List all tracked sessions
    typed.post('/list', {
      schema: {
        response: {
          200: z.object({
            children: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string(),
              pid: z.number()
            }))
          })
        }
      }
    }, async () => {
      const children = getChildren();
      logger.debug(`[CONTROL SERVER] Listing ${children.length} sessions`);
      return { 
        children: children
          .filter(child => child.happySessionId !== undefined)
          .map(child => ({
            startedBy: child.startedBy,
            happySessionId: child.happySessionId!,
            pid: child.pid
          }))
      }
    });

    // Stop specific session
    typed.post('/stop-session', {
      schema: {
        body: z.object({
          sessionId: z.string()
        }),
        response: {
          200: z.object({
            success: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { sessionId } = request.body;

      logger.debug(`[CONTROL SERVER] Stop session request: ${sessionId}`);
      const success = stopSession(sessionId);
      return { success };
    });

    // Restart all daemon-started sessions on the installed binaries
    // (Original Happy; `happy daemon restart-sessions`, run by install.sh).
    typed.post('/restart-sessions', {
      schema: { body: z.object({ onlyOutdated: z.boolean().optional() }).optional() },
    }, async (request) => {
      if (!restartSessions) return { results: [], skipped: [] };
      logger.debug('[CONTROL SERVER] Restart sessions request');
      return restartSessions({ onlyOutdated: request.body?.onlyOutdated });
    });

    // Spawn new session
    typed.post('/spawn-session', {
      schema: {
        body: z.object({
          directory: z.string(),
          sessionId: z.string().optional(),
          agent: z.enum(['claude', 'codex']).optional(),
          permissionMode: z.string().optional(),
          modelMode: z.string().optional(),
          effortLevel: z.string().optional(),
          environmentVariables: z.record(z.string(), z.string()).optional(),
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            sessionId: z.string().optional(),
            approvedNewDirectoryCreation: z.boolean().optional()
          }),
          409: z.object({
            success: z.boolean(),
            requiresUserApproval: z.boolean().optional(),
            actionRequired: z.string().optional(),
            directory: z.string().optional()
          }),
          500: z.object({
            success: z.boolean(),
            error: z.string().optional()
          })
        }
      }
    }, async (request, reply) => {
      const { directory, sessionId, agent, permissionMode, modelMode, effortLevel, environmentVariables } = request.body;

      logger.debug(`[CONTROL SERVER] Spawn session request: dir=${directory}, sessionId=${sessionId || 'new'}, agent=${agent || 'default'}`);
      const result = await spawnSession({ directory, sessionId, agent, permissionMode, modelMode, effortLevel, environmentVariables });

      switch (result.type) {
        case 'success':
          // Check if sessionId exists, if not return error
          if (!result.sessionId) {
            reply.code(500);
            return {
              success: false,
              error: 'Failed to spawn session: no session ID returned'
            };
          }
          return {
            success: true,
            sessionId: result.sessionId,
            approvedNewDirectoryCreation: true
          };
        
        case 'requestToApproveDirectoryCreation':
          reply.code(409); // Conflict - user input needed
          return { 
            success: false,
            requiresUserApproval: true,
            actionRequired: 'CREATE_DIRECTORY',
            directory: result.directory
          };
        
        case 'error':
          reply.code(500);
          return { 
            success: false,
            error: result.errorMessage
          };
      }
    });

    // Stop daemon
    typed.post('/stop', {
      schema: {
        response: {
          200: z.object({
            status: z.string()
          })
        }
      }
    }, async () => {
      logger.debug('[CONTROL SERVER] Stop daemon request received');

      // Give time for response to arrive
      setTimeout(() => {
        logger.debug('[CONTROL SERVER] Triggering daemon shutdown');
        requestShutdown();
      }, 50);

      return { status: 'stopping' };
    });

  });
  return { app, controlToken };
}

export async function startDaemonControlServer(options: Parameters<typeof createDaemonControlServer>[0]) {
  const { app, controlToken } = createDaemonControlServer(options);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const port = Number(new URL(address).port);
  logger.debug(`[CONTROL SERVER] Started on port ${port}`);
  return { port, controlToken, stop: () => app.close() };
}
