<template>
  <el-dialog
    v-model="dialogVisible"
    title="收到文件传输请求"
    width="520px"
    class="max-w-[92vw]"
    append-to-body
    align-center
    destroy-on-close
    :close-on-click-modal="false"
    :show-close="false"
  >
    <div v-if="request" class="space-y-3.5">
      <div class="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2.5">
        <div>
          <div class="font-semibold text-slate-800">{{ request.fromDevice.nickname }}</div>
          <div class="text-xs text-slate-400">{{ request.fromDevice.os_name }} · {{ request.fromDevice.ip }}</div>
        </div>
        <el-tag type="primary" effect="light">
          {{ request.filesMeta.length }} 个文件 · {{ formatBytes(request.totalBytes) }}
        </el-tag>
      </div>

      <div v-if="request.previews.length > 0" class="grid grid-cols-3 gap-2">
        <div
          v-for="item in request.previews"
          :key="item.fileIndex"
          class="relative overflow-hidden rounded-lg border border-slate-200 bg-slate-100"
        >
          <img :src="item.thumbnail" alt="预览" class="h-24 w-full object-cover" />
          <span
            v-if="item.kind === 'video'"
            class="absolute bottom-1 right-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white"
          >
            视频 {{ item.duration }}s
          </span>
        </div>
      </div>

      <div class="max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-slate-200 p-2">
        <div
          v-for="(file, idx) in request.filesMeta.slice(0, 50)"
          :key="idx"
          class="flex items-center justify-between text-xs"
        >
          <span class="truncate pr-3 text-slate-700">{{ file.relative_path || file.name }}</span>
          <span class="shrink-0 text-slate-400">{{ formatBytes(file.size) }}</span>
        </div>
        <div v-if="request.filesMeta.length > 50" class="pt-1 text-center text-xs text-slate-400">
          还有 {{ request.filesMeta.length - 50 }} 个文件...
        </div>
      </div>

      <div v-if="capability.hasFsAccess" class="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
        <el-checkbox v-model="overwriteExisting" size="small">
          目录中已有同名文件时直接替换（默认不覆盖，自动保存为「文件名 (1)」）
        </el-checkbox>
      </div>

      <div v-if="dialogError" class="rounded-lg bg-red-50 p-2.5 text-xs text-red-700">
        {{ dialogError }}
      </div>

      <div
        v-if="store.wsStatus !== 'connected' || store.incomingVerifyStatus !== 'ready'"
        class="flex items-center justify-between gap-2 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-800"
      >
        <span>
          <template v-if="store.incomingVerifyStatus === 'checking'"> 正在核对邀请是否仍然有效... </template>
          <template v-else> 连接已断开或邀请尚未核对，恢复连接并核对后方可接收 </template>
        </span>
        <el-button
          v-if="store.wsStatus === 'connected' && store.incomingVerifyStatus !== 'checking'"
          size="small"
          link
          type="primary"
          @click="store.verifyIncomingRequest()"
        >
          重新核对
        </el-button>
      </div>

      <div v-if="defaultPlan && !defaultPlan.allowed" class="rounded-lg bg-amber-50 p-2.5 text-xs text-amber-800">
        {{ defaultPlan.reason }}
      </div>

      <div v-else-if="capability.isMobile" class="rounded-lg bg-blue-50 p-2.5 text-xs text-blue-700">
        <template v-if="defaultPlan && defaultPlan.tier === 'opfs'">
          已启用手机磁盘缓存（OPFS），大文件不占内存；接收后自动发起浏览器下载，也可在卡片中一键存相册 /
          分享（传输期间请保持屏幕常亮）。
        </template>
        <template v-else> 当前手机浏览器使用内存接收（上限 200 MiB），接收完成后自动发起浏览器下载。 </template>
      </div>
    </div>

    <template #footer>
      <div class="flex flex-wrap justify-end gap-2">
        <el-button :disabled="accepting" @click="store.rejectIncomingRequest()">拒绝</el-button>
        <el-button
          v-if="capability.hasFsAccess"
          plain
          :loading="accepting"
          :disabled="inviteBlocked || Boolean(defaultPlan && !defaultPlan.allowed)"
          @click="handleAccept(false)"
        >
          默认下载
        </el-button>
        <el-button
          type="primary"
          :loading="accepting"
          :disabled="inviteBlocked || (!capability.hasFsAccess && Boolean(defaultPlan && !defaultPlan.allowed))"
          @click="handleAccept(capability.hasFsAccess)"
        >
          {{ capability.hasFsAccess ? "选择保存目录并接收" : "立即接收" }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup>
import { computed, ref, watch } from "vue";
import { useTransferStore } from "@/store/transfer";
import { formatBytes } from "@/utils/transfer/protocol";
import { getStorageCapability, resolveReceiveStoragePlan } from "@/utils/transfer/file_writer";

const store = useTransferStore();
const request = computed(() => store.incomingRequest);
const dialogVisible = computed({
  get: () => Boolean(store.incomingRequest),
  set: () => {},
});
const capability = getStorageCapability();
const overwriteExisting = ref(false);
const defaultPlan = ref(null);
const dialogError = ref("");
const accepting = ref(false);

const inviteBlocked = computed(() => store.wsStatus !== "connected" || store.incomingVerifyStatus !== "ready");

watch(
  request,
  async (nextReq, _prevReq, onCleanup) => {
    let stale = false;
    onCleanup(() => {
      stale = true;
    });
    overwriteExisting.value = false;
    dialogError.value = "";
    defaultPlan.value = null;
    accepting.value = false;
    if (!nextReq) return;
    const targetSessionId = nextReq.sessionId;
    const plan = await resolveReceiveStoragePlan({
      filesMeta: nextReq.filesMeta,
      saveTarget: null,
      capability,
    });
    if (stale || !request.value || request.value.sessionId !== targetSessionId) {
      return;
    }
    defaultPlan.value = plan;
  },
  { immediate: true }
);

async function handleAccept(choosePath) {
  const currentReq = request.value;
  if (!currentReq) return;
  const targetSessionId = currentReq.sessionId;
  dialogError.value = "";
  accepting.value = true;
  try {
    await store.acceptIncomingRequest({
      choosePath,
      conflictPolicy: overwriteExisting.value ? "overwrite" : "keep-both",
    });
  } catch (err) {
    if (request.value && request.value.sessionId === targetSessionId) {
      dialogError.value = err && err.message ? err.message : "无法准备本地写入位置，请重试";
    }
  } finally {
    if (!request.value || request.value.sessionId === targetSessionId) {
      accepting.value = false;
    }
  }
}
</script>
