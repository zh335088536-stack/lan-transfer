"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  const { router, controller } = app;

  router.post("/device/register", controller.device.register);
  router.post("/device/nickname", controller.device.updateNickname);
  router.get("/device/config", controller.device.getConfig);
};
