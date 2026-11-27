// The model Maurice recommends as a household's default, and the ones it
// recommended before.
//
// A household whose default is one of the former recommendations follows the
// current one at the next start (db.ts): changing the recommendation when the
// provider renews its models is an edit here, not a migration written for the
// occasion. A household whose admin chose another model keeps it.
//
// No import: db.ts reads this while the tables are being made.

/** What a household uses unless its admin chose otherwise. Scaleway. */
export const RECOMMENDED_DEFAULT = "deepseek-v4.1-flash";

/** Earlier recommendations, oldest first. A household still on one of them
 *  never chose it over the current one: it moves. */
export const FORMER_DEFAULTS: readonly string[] = ["deepseek-v4-flash-0731"];
