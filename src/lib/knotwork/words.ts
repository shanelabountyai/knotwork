// Small wording rules for things people read (PRD DUX-6, D-205). PURE.

/** "1 child", "2 children", "0 children". */
export const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The opening of a letter or reminder. A household entered as "The Lindqvists" is greeted by its name alone ("The
 * Lindqvists,"); a person or anything else keeps "Dear" ("Dear Great-aunt Odile,"). The name is shown as entered.
 */
export const salutation = (name: string) => (/^the\s/i.test(name.trim()) ? `${name},` : `Dear ${name},`);
