export const total = (rows, client) => rows.filter((r) => r.client === client).reduce((n, r) => n + r.sum, 0);
