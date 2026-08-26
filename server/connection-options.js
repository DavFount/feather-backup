/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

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

