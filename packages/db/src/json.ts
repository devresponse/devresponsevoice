/** A JSON value as pg returns a json or jsonb column. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
