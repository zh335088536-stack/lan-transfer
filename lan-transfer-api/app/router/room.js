"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  const { router, controller } = app;

  router.post("/room/create", controller.room.create);
  router.post("/room/join", controller.room.join);
  router.post("/room/leave", controller.room.leave);
  router.post("/room/close", controller.room.close);
};
