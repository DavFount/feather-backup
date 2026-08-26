'use strict';

function mysqlOptions(config) {
  return {
    ...config,
    dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP', 'TIME'],
    supportBigNumbers: true,
    bigNumberStrings: true,
    multipleStatements: false,
  };
}

module.exports = { mysqlOptions };

