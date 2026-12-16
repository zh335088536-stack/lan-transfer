<template>
  <el-dialog
    :model-value="modelValue"
    title="跨网段房间 / 手机扫码互传"
    width="440px"
    class="max-w-[92vw]"
    append-to-body
    align-center
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="store.currentRoom" class="space-y-4 text-center">
      <div class="rounded-xl bg-blue-50 p-4">
        <div class="text-xs text-slate-500">当前 6 位房间码（同事输入或扫码即可直连）</div>
        <div class="mt-1 text-3xl font-bold tracking-widest text-blue-600">
          {{ store.currentRoom.code }}
        </div>
        <div class="mt-1 text-xs text-slate-400">
          有效期至 {{ store.currentRoom.expire_time }}
          <span v-if="store.currentRoom.has_pin" class="ml-1 text-amber-600">· 已设口令</span>
        </div>
      </div>

      <div v-if="qrDataUrl" class="flex flex-col items-center">
        <img :src="qrDataUrl" alt="房间二维码" class="h-48 w-48 rounded-lg border border-slate-200 p-2" />
        <p class="mt-2 text-xs text-slate-500">手机连公司 Wi-Fi 扫码，立即和本机互传照片/视频</p>
      </div>

      <div class="flex flex-wrap justify-center gap-2 pt-2">
        <el-button @click="copyRoomLink">复制入房链接</el-button>
        <el-button type="warning" plain @click="handleLeave(false)">退出房间</el-button>
        <el-button
          v-if="store.currentRoom.creator_device_id === store.selfDevice.id"
          type="danger"
          plain
          @click="handleLeave(true)"
        >
          关闭房间
        </el-button>
      </div>
    </div>

    <el-tabs v-else v-model="activeTab">
      <el-tab-pane label="加入已有房间" name="join">
        <el-form label-position="top" class="mt-2" @submit.prevent="handleJoin">
          <el-form-item label="6 位房间码">
            <el-input v-model="joinForm.code" maxlength="6" placeholder="例如 482910" size="large" clearable />
          </el-form-item>
          <el-form-item label="房间口令（无口令请留空）">
            <el-input v-model="joinForm.pin" type="password" show-password placeholder="可选" />
          </el-form-item>
          <el-button type="primary" class="w-full" size="large" :loading="submitting" @click="handleJoin">
            进入房间
          </el-button>
        </el-form>
      </el-tab-pane>

      <el-tab-pane label="创建新房间" name="create">
        <el-form label-position="top" class="mt-2" @submit.prevent="handleCreate">
          <el-form-item label="房间名称（可选）">
            <el-input v-model="createForm.roomName" maxlength="32" placeholder="例如 会议室大屏 / 手机传图" />
          </el-form-item>
          <el-form-item label="访问口令（可选，4~16 位）">
            <el-input v-model="createForm.pin" type="password" show-password placeholder="不设口令直接加入" />
          </el-form-item>
          <el-button type="primary" class="w-full" size="large" :loading="submitting" @click="handleCreate">
            生成 6 位码与二维码
          </el-button>
        </el-form>
      </el-tab-pane>
    </el-tabs>
  </el-dialog>
</template>

<script setup>
import { reactive, ref, watch } from "vue";
import QRCode from "qrcode";
import { ElMessage } from "element-plus";
import { useTransferStore } from "@/store/transfer";

const props = defineProps({
  modelValue: { type: Boolean, required: true },
  initialCode: { type: String, default: "" },
});
const emit = defineEmits(["update:modelValue"]);

const store = useTransferStore();
const activeTab = ref("join");
const submitting = ref(false);
const qrDataUrl = ref("");

const joinForm = reactive({ code: "", pin: "" });
const createForm = reactive({ roomName: "", pin: "" });

async function renderRoomQr(code) {
  if (!code) {
    qrDataUrl.value = "";
    return;
  }
  const url = `${window.location.origin}${window.location.pathname}#/?room=${encodeURIComponent(code)}`;
  qrDataUrl.value = await QRCode.toDataURL(url, { width: 220, margin: 1 });
}

watch(
  () => [props.modelValue, store.currentRoom && store.currentRoom.code],
  ([visible, code]) => {
    if (visible && code) {
      renderRoomQr(code);
    }
    if (visible && props.initialCode && !store.currentRoom) {
      activeTab.value = "join";
      joinForm.code = props.initialCode;
    }
  },
  { immediate: true }
);

async function handleCreate() {
  submitting.value = true;
  try {
    const room = await store.createNewRoom({
      roomName: createForm.roomName,
      pin: createForm.pin,
    });
    await renderRoomQr(room.code);
  } finally {
    submitting.value = false;
  }
}

async function handleJoin() {
  if (!joinForm.code.trim()) {
    ElMessage.warning("请输入 6 位房间码");
    return;
  }
  submitting.value = true;
  try {
    await store.joinExistingRoom({ code: joinForm.code, pin: joinForm.pin });
    emit("update:modelValue", false);
  } finally {
    submitting.value = false;
  }
}

async function handleLeave(closeServer) {
  await store.leaveCurrentRoom(closeServer);
  emit("update:modelValue", false);
}

async function copyRoomLink() {
  if (!store.currentRoom) return;
  const url = `${window.location.origin}${window.location.pathname}#/?room=${encodeURIComponent(store.currentRoom.code)}`;
  await navigator.clipboard.writeText(url);
  ElMessage.success("入房链接已复制");
}
</script>
