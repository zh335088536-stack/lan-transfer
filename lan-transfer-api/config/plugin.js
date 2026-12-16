"use strict";

module.exports = {
  routerPlus: { enable: true, package: "egg-router-plus" },
  static: { enable: false },
  validate: { enable: true, package: "egg-validate" },
  sequelize: { enable: true, package: "egg-sequelize" },
  redis: { enable: true, package: "egg-redis" },
};
