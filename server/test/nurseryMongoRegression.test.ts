import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/testApp';
import { games } from '../src/gameStore';
import CardModel from '../src/models/Card';

const NURSERY_FLAG = 'nursery_only';
const SAFE_HOSTS = new Set(['127.0.0.1', 'localhost']);

function guardedTestUri(): string {
  const value = process.env.MONGODB_TEST_URI;
  if (!value) {
    throw new Error('MONGODB_TEST_URI is required for the isolated uu_test regression; refusing database access');
  }

  let uri: URL;
  try {
    uri = new URL(value);
  } catch {
    throw new Error('MONGODB_TEST_URI must be a valid MongoDB URI');
  }

  const database = decodeURIComponent(uri.pathname.replace(/^\//, '').split('/')[0] || '');
  if (!SAFE_HOSTS.has(uri.hostname) || database !== 'uu_test') {
    throw new Error('MONGODB_TEST_URI rejected: only loopback host and database uu_test are permitted');
  }

  if (uri.protocol !== 'mongodb:' && uri.protocol !== 'mongodb+srv:') {
    throw new Error('MONGODB_TEST_URI must use a MongoDB protocol');
  }

  return value;
}

function uniqueToken(): string {
  return `${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2)}`;
}

describe('MongoDB Nursery regression (isolated uu_test only)', () => {
  if (!process.env.MONGODB_TEST_URI) {
    it.skip('requires MONGODB_TEST_URI; MongoDB integration coverage was not run', () => {});
    return;
  }

  const uri = guardedTestUri();
  let createdIds: mongoose.Types.ObjectId[] = [];
  let createdGameId: string | undefined;

  beforeAll(async () => {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 1500 });
  });

  afterEach(async () => {
    if (createdGameId) {
      games.delete(createdGameId);
      createdGameId = undefined;
    }
    if (createdIds.length) {
      await CardModel.deleteMany({ _id: { $in: createdIds } });
      createdIds = [];
    }
  });

  afterAll(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });

  it('round-trips nursery_only and deals flagged cards only to nursery/stable', async () => {
    const token = uniqueToken();
    const flaggedIds = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId());
    const regularIds = Array.from({ length: 12 }, () => new mongoose.Types.ObjectId());
    createdIds = [...flaggedIds, ...regularIds];

    await CardModel.insertMany([
      ...flaggedIds.map((id, index) => ({
        _id: id,
        name: `Nursery DB regression ${token} ${index}`,
        type: 'baby_unicorn',
        source_zone: NURSERY_FLAG,
        deck_count: 1,
        active: true,
        effects: [],
      })),
      ...regularIds.map((id, index) => ({
        _id: id,
        name: `Ordinary DB regression ${token} ${index}`,
        type: 'magic',
        deck_count: 1,
        active: true,
        effects: [],
      })),
    ]);

    const stored = await CardModel.find({ _id: { $in: createdIds } }).lean();
    expect(stored).toHaveLength(createdIds.length);
    expect(stored.filter((card) => card.source_zone === NURSERY_FLAG)).toHaveLength(flaggedIds.length);
    for (const id of regularIds) {
      const card = stored.find((entry) => String(entry._id) === String(id));
      expect(card).toBeDefined();
      expect(card).not.toHaveProperty('source_zone');
    }

    const response = await request(app)
      .post('/api/game')
      .send({ players: [{ id: `nursery_${token}_a` }, { id: `nursery_${token}_b` }] });
    expect(response.status).toBe(201);
    createdGameId = response.body.id;
    const state = response.body.state;
    const flagged = new Set(flaggedIds.map(String));
    const regular = new Set(regularIds.map(String));
    const stables: string[] = state.players.flatMap((player: any) => player.stable);
    const hands: string[] = state.players.flatMap((player: any) => player.hand);
    const deck: string[] = state.deck;
    const discard: string[] = state.discard;

    expect(stables.filter((id) => flagged.has(id))).toHaveLength(2);
    expect(state.nursery.filter((id: string) => flagged.has(id))).toHaveLength(1);
    expect([...deck, ...hands, ...discard].some((id) => flagged.has(id))).toBe(false);
    expect([...stables, ...state.nursery, ...deck, ...hands, ...discard]
      .filter((id) => regular.has(id))).toHaveLength(regularIds.length);
    expect([...deck, ...hands].some((id) => regular.has(id))).toBe(true);
  });
});
