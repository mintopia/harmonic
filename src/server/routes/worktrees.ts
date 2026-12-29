import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ExecutionContext } from '../app.js';
import { DomainError } from '../../domain/errors.js';
import { errorResponse, unsavedCloneSchema, worktreeInventorySchema } from '../schemas.js';
import { worktreesToApi } from '../dto.js';
import { listResponse, paginate, paginationQuerySchema } from '../pagination.js';

const worktreesResponseSchema = listResponse('worktrees', worktreeInventorySchema).extend({
  reconciledAt: z.number().nullable().meta({ example: 1784032260000 }),
});
const cleanupResponseSchema = z.object({ removed: z.boolean() });
const dirtyFilesResponseSchema = z.object({ files: z.array(z.string()), clones: z.array(unsavedCloneSchema).readonly() });
const cleanupParamsSchema = z.object({ id: z.string().min(1).meta({ example: 'WzEsIi9kYXRhL3dvcmt0cmVlcy90YXNrLTQyIl0' }) });
const workspaceQuerySchema = z.object({ workspaceId: z.coerce.number().int().positive().optional() });
const cleanupQuerySchema = workspaceQuerySchema.extend({
  discardClones: z.enum(['true', 'false']).optional().describe('`true` also discards clones inside the worktree that hold unpushed or uncommitted work.'),
});

export async function worktreeRoutes(fastify: FastifyInstance, ctx: Pick<ExecutionContext, 'worktreeInventory' | 'forceCleanupWorktree' | 'dirtyWorktreeFiles' | 'worktreesReconciledAt'>): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.get('/worktrees', {
    schema: {
      tags: ['Worktrees'],
      description: 'A read-time inventory of every Git worktree joined to mirrored Tasks and Epics. The state is never persisted.',
      security: [{ bearerAuth: [] }, { sessionCookie: [] }],
      querystring: paginationQuerySchema.merge(workspaceQuerySchema),
      response: { 200: worktreesResponseSchema.describe('The current worktree inventory snapshot.') },
    },
  }, async (req) => {
    const { limit, offset, workspaceId } = req.query;
    const worktrees = worktreesToApi(await ctx.worktreeInventory.snapshot()).filter((worktree) => workspaceId === undefined || worktree.workspaceId === workspaceId);
    const { items, total } = paginate([...worktrees], { limit, offset });
    return { worktrees: items, total, reconciledAt: ctx.worktreesReconciledAt() };
  });

  app.post('/worktrees/:id/cleanup', {
    schema: {
      tags: ['Worktrees'],
      description: 'Human-only, confirmed removal of a managed worktree and its Harmonic branch. Dirty and unreadable worktrees are never removed automatically; this is the explicit operator disposition path. A worktree holding a clone with unpushed or uncommitted work is refused unless `discardClones` is `true`.',
      security: [{ bearerAuth: [] }, { sessionCookie: [] }],
      params: cleanupParamsSchema,
      querystring: cleanupQuerySchema,
      response: {
        200: cleanupResponseSchema.describe('Whether the worktree was removed.'),
        403: errorResponse('The worktree is outside Harmonic’s managed worktree root.'),
        404: errorResponse('No managed worktree exists for this Task.'),
        409: errorResponse('A clone inside the worktree holds unpushed or uncommitted work.'),
      },
    },
  }, async (req) => {
    const removed = await ctx.forceCleanupWorktree(req.params.id, req.query.workspaceId, { discardClones: req.query.discardClones === 'true' });
    if (removed === null) throw new DomainError('not_found', 'no worktree exists for this inventory entry');
    return { removed };
  });

  app.get('/worktrees/:id/dirty-files', {
    schema: {
      tags: ['Worktrees'],
      description: 'The uncommitted paths, and the clones with unpushed or uncommitted work, that a forced cleanup would discard.',
      security: [{ bearerAuth: [] }, { sessionCookie: [] }],
      params: cleanupParamsSchema,
      querystring: workspaceQuerySchema,
      response: {
        200: dirtyFilesResponseSchema.describe('The unsaved work that cleanup would discard.'),
        403: errorResponse('The worktree is outside Harmonic’s managed worktree root.'),
        404: errorResponse('No managed worktree exists for this Task.'),
      },
    },
  }, async (req) => {
    const unsaved = await ctx.dirtyWorktreeFiles(req.params.id, req.query.workspaceId);
    if (unsaved === null) throw new DomainError('not_found', 'no worktree exists for this inventory entry');
    return unsaved;
  });
}
