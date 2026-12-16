import { createRouter, createWebHashHistory } from "vue-router";
import TransferWorkbench from "@/views/transfer/index.vue";

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: "/",
      name: "TransferWorkbench",
      component: TransferWorkbench,
    },
    {
      path: "/:pathMatch(.*)*",
      redirect: "/",
    },
  ],
});

export default router;
