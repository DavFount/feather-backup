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

function observeConnectionErrors(connection, onError = () => {}) {
  connection.on('error', onError);
  return connection;
}

module.exports = { mysqlOptions, observeConnectionErrors };

