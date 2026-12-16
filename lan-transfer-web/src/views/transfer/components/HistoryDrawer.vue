<template>
  <el-drawer
    :model-value="modelValue"
    title="本机传输历史"
    size="420px"
    class="max-w-[95vw]"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-loading="loading" class="space-y-3">
      <el-empty v-if="!loading && records.length === 0" description="暂无传输记录" />

      <div v-for="item in records" :key="item.id" class="rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 text-sm font-medium text-slate-800">
            <el-tag size="small" :type="item.sender_device_id === store.selfDevice.id ? 'primary' : 'success'">
              {{ item.sender_device_id === store.selfDevice.id ? "发出" : "收到" }}
            </el-tag>
            <span class="truncate">
              {{ item.sender_device_id === store.selfDevice.id ? item.receiver_nickname : item.sender_nickname }}
            </span>
          </div>
          <el-tag size="small" :type="statusTagType(item.status)" effect="plain">
            {{ statusLabel(item.status) }}
          </el-tag>
        </div>

        <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
          <span>{{ item.file_count }} 项 · {{ formatBytes(item.total_bytes) }}</span>
          <span>{{ item.transport_mode === 10 ? "⚡ P2P直连" : "🔄 流式中继" }}</span>
          <span v-if="item.avg_speed_bps > 0">{{ formatSpeed(item.avg_speed_bps) }}</span>
        </div>

        <div class="mt-1.5 truncate text-xs text-slate-600">
          {{ summarizeFiles(item.file_list) }}
        </div>

        <div v-if="item.error_message" class="mt-1 truncate text-[11px] text-red-500">
          {{ item.error_message }}
        </div>

        <div class="mt-1 text-[11px] text-slate-400">{{ item.create_time }}</div>
      </div>
    </div>
  </el-drawer>
</template>

<script setup>
import { ref, watch } from "vue";
import { listTransferRecords } from "@/request/api/record";
import { useTransferStore } from "@/store/transfer";
import { formatBytes, formatSpeed } from "@/utils/transfer/protocol";

const props = defineProps({
  modelValue: { type: Boolean, required: true },
});
const emit = defineEmits(["update:modelValue"]);

const store = useTransferStore();
const loading = ref(false);
const records = ref([]);

async function loadRecords() {
  if (!store.selfDevice.id) return;
  loading.value = true;
  try {
    const res = await listTransferRecords({
      page: 1,
      page_size: 30,
    });
    records.value = res.list;
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.modelValue,
  (visible) => {
    if (visible) loadRecords();
  }
);

function statusLabel(status) {
  const map = { 10: "传输中", 20: "已完成", 30: "失败", 40: "已取消", 50: "已拒绝" };
  return map[status] || "未知";
}

function statusTagType(status) {
  const map = { 10: "primary", 20: "success", 30: "danger", 40: "info", 50: "warning" };
  return map[status] || "info";
}

function summarizeFiles(fileList) {
  if (!Array.isArray(fileList) || fileList.length === 0) return "-";
  const first = fileList[0].name;
  return fileList.length > 1 ? `${first} 等 ${fileList.length} 个文件` : first;
}
</script>
