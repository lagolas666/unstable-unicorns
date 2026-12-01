import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import Card from '../src/models/Card';
import cardsRouter from '../src/routes/cards';

const app = express();
app.use('/api/cards', cardsRouter);

function mockAggregate(result: unknown[] | Error) {
  const run = () => result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  return jest.spyOn(Card, 'aggregate').mockReturnValue({
    exec: run,
    then: (resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
      run().then(resolve, reject),
  } as any);
}

function expectExactCardShape(cards: unknown[], expectedCount: number) {
  expect(cards).toHaveLength(expectedCount);
  for (const card of cards as Array<Record<string, unknown>>) {
    expect(Object.keys(card).sort()).toEqual(['description', 'effects', 'id', 'image', 'name', 'type']);
    expect(typeof card.id).toBe('string');
    expect(typeof card.name).toBe('string');
    expect(typeof card.type).toBe('string');
    expect(typeof card.description).toBe('string');
    expect(card.image === null || typeof card.image === 'string').toBe(true);
    expect(Array.isArray(card.effects)).toBe(true);
    for (const effect of card.effects as Array<Record<string, unknown>>) {
      expect(Object.keys(effect).sort()).toEqual(['actions', 'conditions', 'trigger']);
      expect(typeof effect.trigger).toBe('string');
      expect(Array.isArray(effect.conditions)).toBe(true);
      expect(Array.isArray(effect.actions)).toBe(true);
      for (const action of effect.actions as Array<Record<string, unknown>>) {
        expect(typeof action.kind).toBe('string');
        expect(typeof action.optional).toBe('boolean');
      }
    }
  }
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /api/cards/featured/random', () => {
  it('returns two active catalogue cards in the complete game-card shape', async () => {
    const records = [
      {
        _id: new Types.ObjectId('64b000000000000000000001'),
        name: 'Радужный единорог',
        type: 'magical_unicorn',
        description: 'Войдя в Конюшню, возьмите карту.',
        image: '/cards/rainbow.png',
        effects: [{ trigger: 'on_enter_stable', conditions: [], actions: [{ kind: 'draw', optional: false }] }],
      },
      {
        _id: new Types.ObjectId('64b000000000000000000002'),
        name: 'Лунная кошка',
        type: 'basic_unicorn',
        description: 'Тихо мурлычет.',
        image: null,
        effects: [],
      },
    ];
    const aggregate = mockAggregate(records);

    const response = await request(app).get('/api/cards/featured/random');

    expect(response.status).toBe(200);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate.mock.calls[0][0]).toContainEqual({ $match: { active: true } });
    expect(aggregate.mock.calls[0][0]).toContainEqual({ $sample: { size: 2 } });
    expect(Array.isArray(response.body)).toBe(true);
    expectExactCardShape(response.body, 2);
    expect(response.body).toEqual([
      {
        id: '64b000000000000000000001',
        name: 'Радужный единорог',
        type: 'magical_unicorn',
        description: 'Войдя в Конюшню, возьмите карту.',
        image: '/cards/rainbow.png',
        effects: [{ trigger: 'on_enter_stable', conditions: [], actions: [{ kind: 'draw', optional: false }] }],
      },
      {
        id: '64b000000000000000000002',
        name: 'Лунная кошка',
        type: 'basic_unicorn',
        description: 'Тихо мурлычет.',
        image: null,
        effects: [],
      },
    ]);
  });

  it('returns the one available active card without fabricating a duplicate', async () => {
    const record = {
      _id: new Types.ObjectId('64b000000000000000000003'),
      name: 'Единственная карта',
      type: 'basic_unicorn',
      description: 'Одна карта в каталоге.',
      image: '/cards/only.png',
      effects: [],
    };
    const aggregate = mockAggregate([record]);

    const response = await request(app).get('/api/cards/featured/random');

    expect(response.status).toBe(200);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate.mock.calls[0][0]).toContainEqual({ $match: { active: true } });
    expect(aggregate.mock.calls[0][0]).toContainEqual({ $sample: { size: 2 } });
    expect(Array.isArray(response.body)).toBe(true);
    expectExactCardShape(response.body, 1);
    expect(response.body).toEqual([
      {
        id: '64b000000000000000000003',
        name: 'Единственная карта',
        type: 'basic_unicorn',
        description: 'Одна карта в каталоге.',
        image: '/cards/only.png',
        effects: [],
      },
    ]);
  });

  it('returns an empty array when there are no active cards', async () => {
    const aggregate = mockAggregate([]);

    const response = await request(app).get('/api/cards/featured/random');

    expect(response.status).toBe(200);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate.mock.calls[0][0]).toContainEqual({ $match: { active: true } });
    expect(aggregate.mock.calls[0][0]).toContainEqual({ $sample: { size: 2 } });
    expect(response.body).toEqual([]);
  });

  it('returns HTTP 500 when the catalogue aggregation fails', async () => {
    const aggregate = mockAggregate(new Error('database unavailable'));

    const response = await request(app).get('/api/cards/featured/random');

    expect(response.status).toBe(500);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate.mock.calls[0][0]).toContainEqual({ $match: { active: true } });
    expect(aggregate.mock.calls[0][0]).toContainEqual({ $sample: { size: 2 } });
  });
});
