const { writeFileSync } = require("node:fs");

module.exports.saveReceipt = (path, receipt) => {
  writeFileSync(path, JSON.stringify(receipt));
};
