import Card from '../src/models/Card';
import { CATALOG_TRIGGERS, LEGACY_TRIGGERS } from '../src/data/triggers';

describe('Card effect trigger schema', () => {
  const createCard = (trigger: string) =>
    new Card({
      name: 'Schema validation fixture',
      type: 'magic',
      effects: [{ trigger, actions: [] }],
    });

  it.each(CATALOG_TRIGGERS)('accepts catalog trigger "%s"', (trigger) => {
    expect(createCard(trigger).validateSync()).toBeUndefined();
  });

  it.each(LEGACY_TRIGGERS)('accepts legacy trigger "%s"', (trigger) => {
    expect(createCard(trigger).validateSync()).toBeUndefined();
  });

  it('rejects an unknown trigger', () => {
    const error = createCard('not_a_known_trigger').validateSync();

    expect(error?.errors['effects.0.trigger']?.name).toBe('ValidatorError');
  });
});
