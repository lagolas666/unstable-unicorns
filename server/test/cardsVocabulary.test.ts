import express from 'express';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import cardsRouter from '../src/routes/cards';

type CatalogCard = {
  effects?: Array<{
    trigger?: unknown;
    actions?: Array<{ kind?: unknown }>;
  }>;
};

function nonEmptyStrings(values: unknown[]): string[] {
  return [...new Set(
    values.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
  )].sort();
}

describe('GET /api/cards/vocabulary', () => {
  it('returns the unique sorted kinds and triggers present in the catalog without using a database', async () => {
    const catalogPath = path.join(__dirname, '../data/catalog.v2.json');
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as CatalogCard[];
    const expectedKinds = nonEmptyStrings(
      catalog.flatMap((card) =>
        (card.effects || []).flatMap((effect) =>
          (effect.actions || []).map((action) => action.kind)
        )
      )
    );
    const expectedTriggers = nonEmptyStrings(
      catalog.flatMap((card) => (card.effects || []).map((effect) => effect.trigger))
    );

    const app = express();
    app.use('/api/cards', cardsRouter);

    const response = await request(app).get('/api/cards/vocabulary');

    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual(['kinds', 'triggers']);
    expect(Array.isArray(response.body.kinds)).toBe(true);
    expect(Array.isArray(response.body.triggers)).toBe(true);
    expect(response.body.kinds).toEqual(expectedKinds);
    expect(response.body.triggers).toEqual(expectedTriggers);
    expect(response.body.kinds.every((kind: unknown) => typeof kind === 'string' && kind.trim().length > 0)).toBe(true);
    expect(response.body.triggers.every((trigger: unknown) => typeof trigger === 'string' && trigger.trim().length > 0)).toBe(true);
    expect(new Set(response.body.kinds).size).toBe(response.body.kinds.length);
    expect(new Set(response.body.triggers).size).toBe(response.body.triggers.length);
    expect(response.body.kinds).toEqual([...response.body.kinds].sort());
    expect(response.body.triggers).toEqual([...response.body.triggers].sort());
  });
});
