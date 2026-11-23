import { ACTIONS } from './catalog.js';

/**
 * Turns the top root-cause hypothesis into an action from the catalog: the investigator's own
 * suggestion when it names one, otherwise the first fix the runbooks for that cause recommend.
 * Returns null when neither gives one, e.g. for a cause nobody knows how to fix automatically.
 *
 * `currentReplicas` sizes a scale-up the model didn't size itself (see catalog.js).
 */
export function recommend(hypothesis, { runbookActions = [], currentReplicas }) {
  const suggested = Object.keys(ACTIONS).find((type) => ACTIONS[type].suggestion === hypothesis.suggestedAction);
  const type = suggested ?? runbookActions[0];
  if (!type) return null;

  const params = ACTIONS[type].paramsFor(hypothesis, { currentReplicas });
  return params ? { type, params } : null;
}
