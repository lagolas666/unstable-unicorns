import request from 'supertest';
import productionApp from '../src/index';

describe('Изоляция тестовых маршрутов', () => {
  it('не предоставляет test-helper endpoints в production app даже в тестовой среде', async () => {
    expect((await request(productionApp).post('/api/game/test/create').send({})).status).toBe(404);
    expect((await request(productionApp).get('/api/game/test/state/missing')).status).toBe(404);
    expect((await request(productionApp).post('/api/game/test/set/missing').send({})).status).toBe(404);
  });
});
