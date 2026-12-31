import { z } from 'zod';
import { listResponse } from '../pagination.js';
import { diffFileSchema } from '../../domain/unified-diff.js';

export const diffFilesResponseSchema = listResponse('files', diffFileSchema);

const repoPathSchema = z.string().meta({ example: 'services/api' }).describe("The repo's path in the Working Directory; `.` is the Home Repo.");

export const attemptDiffFilesResponseSchema = listResponse('files', diffFileSchema.extend({ repo: repoPathSchema }));

export const repoDiffsSchema = z
  .array(
    z.object({
      path: repoPathSchema,
      baseBranch: z.string().nullable().meta({ example: 'main' }),
      stat: z.string().nullable().meta({ example: '96\t0\tsrc/server/rate-limit.ts' }).describe('`git diff --numstat` of the repo: empty when unchanged, null when it could not be read.'),
    }),
  )
  .nullable()
  .describe('One entry per repo when the Task spans Child Repos; null otherwise.');
