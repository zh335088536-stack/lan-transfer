"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  const { router, controller } = app;

  router.post("/record/save", controller.record.save);
  router.get("/record/list", controller.record.list);
  router.get("/record/session/:session_id", controller.record.sessionResult);
};
