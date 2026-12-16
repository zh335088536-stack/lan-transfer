"use strict";

const { Subscription } = require("egg");
const dayjs = require("dayjs");

class CleanupSchedule extends Subscription {
  static get schedule() {
    return {
      // 每日凌晨 3 点清理过期房间与超期传输历史
      cron: "0 0 3 * * *",
      type: "worker",
    };
  }

  async subscribe() {
    const { ctx, app } = this;
    const { Op } = app.Sequelize;
    const { ROOM_STATUS } = app.enum.transfer;
    const now = dayjs().format("YYYY-MM-DD HH:mm:ss");
    const retentionDays = app.config.transfer.recordRetentionDays;
    const cutoff = dayjs().subtract(retentionDays, "day").format("YYYY-MM-DD HH:mm:ss");

    const expiredList = await ctx.model.Room.findAll({
      where: {
        status: ROOM_STATUS.ACTIVE,
        expire_time: { [Op.lt]: now },
      },
      attributes: ["id", "code"],
    });

    const [expiredRooms] = await ctx.model.Room.update(
      { status: ROOM_STATUS.EXPIRED },
      {
        where: {
          status: ROOM_STATUS.ACTIVE,
          expire_time: { [Op.lt]: now },
        },
      }
    );

    for (const room of expiredList) {
      await ctx.service.room.revokeRoomAllMembers(room.code, "expired").catch(() => {});
    }

    const deletedRecords = await ctx.model.Record.destroy({
      where: {
        create_time: { [Op.lt]: cutoff },
      },
    });

    app.logger.info(`[CleanupSchedule] 过期房间标记=${expiredRooms}, 清理历史记录=${deletedRecords}`);
  }
}

module.exports = CleanupSchedule;
