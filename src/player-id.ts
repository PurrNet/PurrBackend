/** A player id as identity providers write it: `<provider>:<id>`, e.g. `steam:76561198000000000`. One rule, shared. */
export const PLAYER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
