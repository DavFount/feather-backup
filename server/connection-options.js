'use strict';

function mysqlOptions(config) {
  return {
    ...config,
    dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP', 'TIME'],
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
    multipleStatements: false,
    typeCast(field, next) {
      if (field.type === 'GEOMETRY') return field.buffer();
      return next();
    },
  };
}

module.exports = { mysqlOptions };

