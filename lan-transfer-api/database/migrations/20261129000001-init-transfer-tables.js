"use strict";

const deviceSchema = require("../../app/schema/device");
const roomSchema = require("../../app/schema/room");
const recordSchema = require("../../app/schema/record");

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const mockApp = { Sequelize };

    await queryInterface.createTable("t_transfer_device", deviceSchema(mockApp), {
      charset: "utf8mb4",
      collate: "utf8mb4_unicode_ci",
    });
    await queryInterface.addIndex("t_transfer_device", ["subnet_key", "last_seen_time"], {
      name: "idx_device_subnet_seen",
    });

    await queryInterface.createTable("t_transfer_room", roomSchema(mockApp), {
      charset: "utf8mb4",
      collate: "utf8mb4_unicode_ci",
    });
    await queryInterface.addIndex("t_transfer_room", ["code"], {
      unique: true,
      name: "uk_room_code",
    });
    await queryInterface.addIndex("t_transfer_room", ["status", "expire_time"], {
      name: "idx_room_status_expire",
    });

    await queryInterface.createTable("t_transfer_record", recordSchema(mockApp), {
      charset: "utf8mb4",
      collate: "utf8mb4_unicode_ci",
    });
    await queryInterface.addIndex("t_transfer_record", ["sender_device_id", "create_time"], {
      name: "idx_record_sender_create",
    });
    await queryInterface.addIndex("t_transfer_record", ["receiver_device_id", "create_time"], {
      name: "idx_record_receiver_create",
    });
    await queryInterface.addIndex("t_transfer_record", ["create_time"], {
      name: "idx_record_create",
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable("t_transfer_record");
    await queryInterface.dropTable("t_transfer_room");
    await queryInterface.dropTable("t_transfer_device");
  },
};
