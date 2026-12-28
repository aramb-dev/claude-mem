// SPDX-License-Identifier: Apache-2.0
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { CURATION_ACTIONS, MEMORY_STANDINGS, RECALL_LIMIT } from '../../../../ui/memory-standing.js';
import { emitContextInvalidation } from '../../../../shared/context-invalidation.js';
import { applyCuration, cardsByIds, CurationError } from '../../../memory/standing/curation-store.js';
import { memoryDossier, projectBrief, withCurrentVersions } from '../../../memory/standing/lineage.js';
import { correctMemory } from '../../../memory/save-memory.js';
import type { DatabaseManager } from '../../DatabaseManager.js';
import type { SearchManager } from '../../SearchManager.js';
import { BaseRouteHandler } from '../BaseRouteHandler.js';
import { validateBody } from '../middleware/validateBody.js';
import { isForeignLoopbackBrowserWrite } from './SettingsRoutes.js';

/** Rows ranked before the standing filter, so a filter for replaced memories is not left with an empty page. */
const RECALL_POOL = 120;

const recallSchema = z.object({
  q: z.string().trim().min(1).max(500),
  project: z.string().trim().min(1).optional(),
  type: z.string().trim().min(1).optional(),
  standing: z.enum(MEMORY_STANDINGS).optional(),
});
const curationSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(200),
  // `correct` writes a new memory, so it has its own route.
  action: z.enum(CURATION_ACTIONS).exclude(['correct']),
  other_id: z.number().int().positive().optional(),
}).strict();
const correctionSchema = z.object({
  title: z.string().trim().min(1).max(300),
  text: z.string().trim().min(1).max(20_000),
  facts: z.array(z.string().trim().min(1).max(2_000)).max(50).default([]),
}).strict();

/**
 * What a memory is worth now: recall with the current version first, one memory's dossier, a project's brief, and the
 * marks a person makes. Reads make no model call. Writes refuse other localhost pages, like every other curation write.
 */
export class StandingRoutes extends BaseRouteHandler {
  constructor(private dbManager: DatabaseManager, private searchManager: Pick<SearchManager, 'search'>) { super(); }

  setupRoutes(app: express.Application): void {
    app.get('/api/memory/recall', this.handleRecall);
    app.get('/api/memory/brief', this.handleBrief);
    app.get('/api/memory/:id/dossier', this.handleDossier);
    app.post('/api/memory/curation', validateBody(curationSchema), this.handleCurate);
    app.post('/api/memory/:id/correct', validateBody(correctionSchema), this.handleCorrect);
  }

  private get db() { return this.dbManager.getSessionStore().db; }

  private handleRecall = this.wrapHandler(async (req: Request, res: Response): Promise<void> => {
    const parsed = recallSchema.safeParse(Object.fromEntries(Object.entries(req.query).map(([key, value]) => [key, BaseRouteHandler.firstString(value)])));
    if (!parsed.success) {
      this.badRequest(res, parsed.error.issues.map(issue => `${issue.path.join('.') || 'query'}: ${issue.message}`).join('; '));
      return;
    }
    const { q, project, type, standing } = parsed.data;
    const found = await this.searchManager.search({
      query: q, type: 'observations', format: 'json', limit: standing ? RECALL_POOL : RECALL_LIMIT,
      ...(project ? { project } : {}), ...(type ? { obs_type: type } : {}),
    }) as { observations: Array<{ id: number }> };
    const rows = withCurrentVersions(this.db, found.observations.map(row => row.id))
      .filter(row => (!standing || row.standing === standing) && (!type || row.type === type));
    res.json({ results: rows.slice(0, RECALL_LIMIT) });
  });

  private handleBrief = this.wrapHandler((req: Request, res: Response): void => {
    const project = BaseRouteHandler.firstString(req.query.project)?.trim();
    if (!project) { this.badRequest(res, 'project is required'); return; }
    const requested = Number(BaseRouteHandler.firstString(req.query.decisions) ?? 12);
    if (!Number.isInteger(requested) || requested < 0) { this.badRequest(res, 'decisions must be a whole number'); return; }
    res.json(projectBrief(this.db, project, Math.min(requested, 200)));
  });

  private handleDossier = this.wrapHandler((req: Request, res: Response): void => {
    const id = this.parseIntParam(req, res, 'id');
    if (id === null) return;
    const dossier = memoryDossier(this.db, id);
    if (!dossier) { this.notFound(res, `Memory #${id} not found`); return; }
    res.json(dossier);
  });

  private handleCurate = this.wrapHandler((req: Request, res: Response): void => {
    if (this.refuseForeign(req, res)) return;
    const { ids, action, other_id: otherId } = req.body as z.infer<typeof curationSchema>;
    this.answerCuration(res, () => {
      const memories = applyCuration(this.db, { ids, action, otherId });
      this.announce(memories.map(memory => memory.project));
      return { memories };
    });
  });

  private handleCorrect = this.wrapHandler((req: Request, res: Response): void => {
    if (this.refuseForeign(req, res)) return;
    const id = this.parseIntParam(req, res, 'id');
    if (id === null) return;
    this.answerCuration(res, () => {
      const corrected = correctMemory(this.dbManager, id, req.body as z.infer<typeof correctionSchema>);
      this.announce([corrected.project]);
      return { memory: cardsByIds(this.db, [corrected.id])[0] };
    });
  });

  private refuseForeign(req: Request, res: Response): boolean {
    if (!isForeignLoopbackBrowserWrite(req)) return false;
    res.status(403).json({ error: 'Memory changes from a different localhost origin are not allowed' });
    return true;
  }

  private answerCuration(res: Response, write: () => object): void {
    try { res.json(write()); }
    catch (error) {
      if (!(error instanceof CurationError)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  }

  /** A cached SessionStart block may show what was just retired, so it goes now ('removal') and is rendered again. */
  private announce(projects: string[]): void {
    emitContextInvalidation({ projects: [...new Set(projects)] }, 'curate-memory', 'removal');
  }
}
