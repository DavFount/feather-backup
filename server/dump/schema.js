'use strict';

const crypto = require('node:crypto');
const { quoteIdentifier } = require('./encode-value');

async function captureSchema(connection, database) {
  const [rows] = await connection.query(
    `SELECT TABLE_NAME AS tableName, ENGINE AS engine
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
      ORDER BY TABLE_NAME`,
    [database],
  );

  const tables = [];
  for (const row of rows) {
    const tableName = row.tableName;
    const [createRows] = await connection.query(`SHOW CREATE TABLE ${quoteIdentifier(tableName)}`);
    const [columns] = await connection.query(`SHOW FULL COLUMNS FROM ${quoteIdentifier(tableName)}`);
    const createSql = createRows[0]?.['Create Table'];
    if (!createSql) throw new Error(`SHOW CREATE TABLE returned no DDL for ${tableName}`);
    tables.push({ tableName, engine: row.engine || null, createSql, columns });
  }

  return { tables, fingerprint: schemaFingerprint(tables) };
}

function schemaFingerprint(tables) {
  const canonical = tables.map((table) => ({
    name: table.tableName,
    engine: table.engine,
    createSql: table.createSql.replace(/AUTO_INCREMENT=\d+\s*/gi, ''),
    columns: table.columns.map((column) => ({
      Field: column.Field,
      Type: column.Type,
      Null: column.Null,
      Key: column.Key,
      Default: column.Default,
      Extra: column.Extra,
      Collation: column.Collation,
    })),
  }));
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

module.exports = { captureSchema, schemaFingerprint };

