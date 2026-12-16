<template>
  <el-dialog
    :model-value="modelValue"
    :title="targetPeer ? `发送文本给 ${targetPeer.nickname}` : '发送快捷文本'"
    width="480px"
    class="max-w-[92vw]"
    append-to-body
    align-center
    @update:model-value="emit('update:modelValue', $event)"
  >
    <el-input
      v-model="textContent"
      type="textarea"
      :rows="6"
      placeholder="输入内网链接、代码片段、账号信息或备注，对方收到后一键复制..."
      maxlength="20000"
      show-word-limit
    />
    <template #footer>
      <el-button @click="emit('update:modelValue', false)">取消</el-button>
      <el-button type="primary" :disabled="!textContent.trim()" @click="handleSend"> 立即发送 </el-button>
    </template>
  </el-dialog>
</template>

<script setup>
import { ref, watch } from "vue";

const props = defineProps({
  modelValue: { type: Boolean, required: true },
  targetPeer: { type: Object, default: null },
});
const emit = defineEmits(["update:modelValue", "send"]);

const textContent = ref("");

watch(
  () => props.modelValue,
  (visible) => {
    if (visible) textContent.value = "";
  }
);

function handleSend() {
  if (!textContent.value.trim()) return;
  emit("send", textContent.value);
  emit("update:modelValue", false);
}
</script>
