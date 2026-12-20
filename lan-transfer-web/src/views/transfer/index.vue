<template>
  <div class="flex min-h-screen flex-col bg-slate-50 lg:h-screen lg:overflow-hidden">
    <!-- 顶部栏 -->
    <header class="shrink-0 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div class="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <div class="flex items-center gap-2.5">
          <div class="flex h-8 w-8 items-center justify-center rounded-xl bg-blue-600 text-white shadow-sm">
            <el-icon :size="18"><Promotion /></el-icon>
          </div>
          <div>
            <div class="flex items-center gap-2">
              <h1 class="m-0 text-base font-bold text-slate-900">内网极速传输助手</h1>
              <span
                class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                :class="
                  store.wsStatus === 'connected' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
                "
              >
                <span
                  class="h-1.5 w-1.5 rounded-full"
                  :class="store.wsStatus === 'connected' ? 'bg-emerald-500' : 'bg-amber-500'"
                />
                {{
                  store.wsStatus === "connected"
                    ? "已连内网"
                    : store.wsStatus === "replaced"
                      ? "已在其他页签打开"
                      : "连接中..."
                }}
              </span>
              <el-tooltip
                v-if="!capability.isSecureContext"
                content="当前为 HTTP 访问，常规文件/图片可极速直传；如需传输 1GB+ 超大视频直接写硬盘，建议配置内网 HTTPS"
                placement="bottom"
              >
                <span
                  class="hidden cursor-help rounded-full bg-amber-50 px-2 py-0.5 text-[11px] text-amber-700 sm:inline-block"
                >
                  HTTP 模式
                </span>
              </el-tooltip>
            </div>
            <div class="text-xs text-slate-400">
              本机：
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 font-medium text-blue-600 hover:underline"
                @click="openNicknameEditor"
              >
                {{ store.selfDevice.nickname || "加载中..." }}
              </button>
              <span v-if="store.selfDevice.ip" class="ml-1.5">({{ store.selfDevice.ip }})</span>
            </div>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <el-button
            :type="store.currentRoom ? 'primary' : 'default'"
            plain
            size="small"
            @click="roomDialogOpen = true"
          >
            <el-icon class="mr-1"><Connection /></el-icon>
            {{ store.currentRoom ? `房间 ${store.currentRoom.code}` : "扫码 / 房间码" }}
          </el-button>
          <el-button size="small" @click="historyOpen = true">
            <el-icon class="mr-1"><Clock /></el-icon>
            记录
          </el-button>
        </div>
      </div>
    </header>

    <!-- 主工作台：桌面端双栏锁定 100vh 内部滚动，无页面滚动条；移动端自动纵向堆叠 -->
    <main
      class="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 px-4 py-3.5 lg:grid lg:min-h-0 lg:grid-cols-12 lg:overflow-hidden"
    >
      <!-- 左侧：在线设备雷达 -->
      <section
        class="flex flex-col rounded-2xl border border-slate-200 bg-white p-4 shadow-sm lg:col-span-7 lg:min-h-0"
      >
        <div class="mb-3 flex shrink-0 items-center justify-between gap-2">
          <div>
            <h2 class="m-0 text-sm font-semibold text-slate-800">
              {{ store.currentRoom ? `房间 ${store.currentRoom.code} 在线设备` : "局域网在线设备" }}
              <span class="ml-1.5 text-xs font-normal text-slate-400">({{ store.peers.length }} 台)</span>
            </h2>
            <p class="m-0 mt-0.5 text-xs text-slate-400">
              点击选中设备，或直接把文件 / 文件夹拖拽到目标设备卡片上即可直传
            </p>
          </div>
          <el-button v-if="store.currentRoom" link type="danger" size="small" @click="store.leaveCurrentRoom(false)">
            退出房间
          </el-button>
        </div>

        <div
          v-if="store.peers.length === 0"
          class="flex flex-1 flex-col items-center justify-center rounded-xl bg-slate-50 px-4 py-8 text-center"
        >
          <div class="mb-2 flex h-12 w-12 items-center justify-center rounded-2xl bg-blue-50 text-blue-500">
            <el-icon :size="24"><Monitor /></el-icon>
          </div>
          <div class="text-sm font-medium text-slate-600">暂无其他在线设备</div>
          <div class="mt-1 text-xs text-slate-400">让同事打开本网址，或生成二维码让手机扫码配对</div>
          <el-button class="mt-3.5" type="primary" plain size="small" @click="roomDialogOpen = true">
            生成扫码二维码
          </el-button>
        </div>

        <div v-else class="flex-1 overflow-y-auto pr-1">
          <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div
              v-for="peer in store.peers"
              :key="peer.id"
              class="cursor-pointer rounded-xl border-2 p-3 transition-all"
              :class="[
                dragHoverPeerId === peer.id
                  ? 'border-blue-500 bg-blue-50/70 shadow-md'
                  : store.selectedPeerId === peer.id
                    ? 'border-blue-500 bg-blue-50/30'
                    : 'border-slate-200 bg-white hover:border-blue-300',
              ]"
              @click="store.selectPeer(peer.id)"
              @dragover.prevent="dragHoverPeerId = peer.id"
              @dragleave="dragHoverPeerId = ''"
              @drop.prevent="handleDropOnPeer($event, peer)"
            >
              <div class="flex items-center gap-2.5">
                <div
                  class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                  :class="peer.device_type === 20 ? 'bg-emerald-50 text-emerald-600' : 'bg-blue-50 text-blue-600'"
                >
                  <el-icon :size="20">
                    <Iphone v-if="peer.device_type === 20" />
                    <Monitor v-else />
                  </el-icon>
                </div>
                <div class="min-w-0 flex-1">
                  <div class="truncate text-sm font-semibold text-slate-800">{{ peer.nickname }}</div>
                  <div class="truncate text-xs text-slate-400">{{ peer.os_name }} · {{ peer.browser_name }}</div>
                  <div class="text-[11px] text-slate-400">{{ peer.ip }}</div>
                </div>
                <el-tag v-if="store.selectedPeerId === peer.id" type="primary" size="small" effect="dark">
                  已选中
                </el-tag>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 右侧：发送操作区 + 实时传输队列 / 收到的文本 -->
      <div class="flex flex-col gap-3.5 lg:col-span-5 lg:min-h-0">
        <!-- 发送操作区 -->
        <section
          class="shrink-0 rounded-2xl border-2 border-dashed p-4 text-center transition-colors"
          :class="isDraggingZone ? 'border-blue-500 bg-blue-50/60' : 'border-slate-300 bg-white hover:border-blue-400'"
          @dragover.prevent="isDraggingZone = true"
          @dragleave="isDraggingZone = false"
          @drop.prevent="handleDropOnZone"
        >
          <div class="text-sm font-medium text-slate-700">
            <template v-if="store.selectedPeer">
              准备发送给 <span class="font-bold text-blue-600">{{ store.selectedPeer.nickname }}</span>
            </template>
            <template v-else> 请先点选左侧在线设备 </template>
          </div>
          <p class="m-0 mt-1 text-xs text-slate-400">
            支持拖入文件/视频/文件夹，或按 <kbd class="rounded bg-slate-100 px-1 py-0.5">Ctrl+V</kbd> 贴截图与文本
          </p>

          <div class="mt-3 flex flex-wrap justify-center gap-2">
            <el-button type="primary" size="small" :disabled="!store.selectedPeer" @click="triggerFilePicker">
              <el-icon class="mr-1"><UploadFilled /></el-icon>
              发文件 / 视频 / 图片
            </el-button>
            <el-button plain size="small" :disabled="!store.selectedPeer" @click="triggerFolderPicker">
              <el-icon class="mr-1"><FolderOpened /></el-icon>
              发文件夹
            </el-button>
            <el-button plain size="small" :disabled="!store.selectedPeer" @click="textDialogOpen = true">
              <el-icon class="mr-1"><ChatDotSquare /></el-icon>
              发文本
            </el-button>
          </div>

          <div v-if="store.clientConfig.relay_enabled" class="mt-2.5 space-y-1">
            <div class="flex items-center justify-center gap-2 text-xs">
              <span class="text-slate-400">通道：</span>
              <el-radio-group
                :model-value="store.preferredChannel"
                size="small"
                @update:model-value="store.setPreferredChannel"
              >
                <el-radio-button value="auto">⚡ P2P 优先</el-radio-button>
                <el-radio-button value="relay">🚀 极速中继 (TCP)</el-radio-button>
              </el-radio-group>
            </div>
            <div class="text-[11px] text-slate-400">
              提示：选择会自动记住；跨网段 / Wi-Fi 传大文件建议选
              <span class="font-medium text-blue-600">极速中继 (TCP)</span>
            </div>
          </div>

          <!-- iOS Safari 对 display:none 的 file input 多选兼容性较差，使用视觉隐藏但可触发 change 的定位方式 -->
          <input
            ref="fileInputRef"
            type="file"
            multiple
            class="pointer-events-none fixed -left-[9999px] top-0 h-px w-px opacity-0"
            @change="handleFileInputChange"
          />
          <input
            ref="folderInputRef"
            type="file"
            multiple
            webkitdirectory
            class="pointer-events-none fixed -left-[9999px] top-0 h-px w-px opacity-0"
            @change="handleFileInputChange"
          />
        </section>

        <!-- 实时传输队列与文本消息（独立内部滚动） -->
        <section class="flex flex-1 flex-col rounded-2xl border border-slate-200 bg-white p-4 shadow-sm lg:min-h-0">
          <div class="mb-2.5 flex shrink-0 items-center justify-between">
            <h2 class="m-0 text-sm font-semibold text-slate-800">传输动态与消息</h2>
            <span class="text-xs text-slate-400">
              {{ store.tasks.length }} 个传输 · {{ store.receivedTexts.length }} 条文本
            </span>
          </div>

          <div
            v-if="store.tasks.length === 0 && store.receivedTexts.length === 0"
            class="flex flex-1 flex-col items-center justify-center rounded-xl bg-slate-50 px-4 py-6 text-center text-xs text-slate-400"
          >
            <div>暂无进行中的传输</div>
            <div class="mt-1">同网段优先 ⚡ P2P 直连，双方页面打开时断线可自动切 🔄 中继断点续传</div>
          </div>

          <div v-else class="flex-1 space-y-2.5 overflow-y-auto pr-1">
            <!-- 传输任务 -->
            <div
              v-for="task in store.tasks"
              :key="task.sessionId"
              class="rounded-xl border border-slate-200 bg-slate-50/70 p-3"
            >
              <div class="flex items-center justify-between gap-2">
                <div class="flex min-w-0 items-center gap-1.5">
                  <el-tag size="small" :type="task.direction === 'send' ? 'primary' : 'success'">
                    {{ task.direction === "send" ? "发送" : "接收" }}
                  </el-tag>
                  <span class="truncate text-xs font-medium text-slate-800">
                    {{ summarizeTaskFiles(task.filesMeta) }}
                  </span>
                </div>
                <div class="flex shrink-0 items-center gap-1">
                  <el-tag size="small" :type="task.transportMode === 10 ? 'success' : 'warning'" effect="plain">
                    {{ task.transportMode === 10 ? "⚡ P2P" : "🔄 中继" }}
                  </el-tag>
                  <el-button
                    v-if="['completed', 'failed', 'cancelled', 'rejected', 'expired'].includes(task.status)"
                    size="small"
                    link
                    type="info"
                    @click="store.removeTask(task.sessionId)"
                  >
                    移除
                  </el-button>
                </div>
              </div>

              <el-progress
                class="mt-2"
                :percentage="task.progress"
                :status="progressBarStatus(task.status)"
                :stroke-width="6"
              />

              <div
                class="mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[11px] tabular-nums text-slate-500"
              >
                <div class="flex flex-wrap items-center gap-2">
                  <span>{{ formatBytes(task.transferredBytes) }} / {{ formatBytes(task.totalBytes) }}</span>
                  <span v-if="task.status === 'transferring'">{{ formatSpeed(task.speedBps) }}</span>
                  <span v-if="task.status === 'transferring'">
                    剩 {{ formatEta(task.totalBytes - task.transferredBytes, task.speedBps) }}
                  </span>
                  <span v-else :class="taskStatusClass(task.status)">{{ taskStatusLabel(task) }}</span>
                  <span v-if="task.errorMessage" class="text-red-500">{{ task.errorMessage }}</span>
                </div>

                <div
                  v-if="['waiting', 'connecting', 'transferring', 'paused', 'reconnecting'].includes(task.status)"
                  class="flex items-center gap-1"
                >
                  <el-button
                    v-if="task.status === 'transferring' && task.transportMode === 10"
                    size="small"
                    link
                    type="primary"
                    @click="store.pauseTask(task.sessionId)"
                  >
                    暂停
                  </el-button>
                  <el-button
                    v-if="task.status === 'paused'"
                    size="small"
                    link
                    type="primary"
                    @click="store.resumeTask(task.sessionId)"
                  >
                    继续
                  </el-button>
                  <el-button size="small" link type="danger" @click="store.cancelTask(task.sessionId)">取消</el-button>
                </div>

                <div v-else-if="task.status === 'unconfirmed'" class="flex items-center gap-1">
                  <el-button size="small" link type="primary" @click="store.queryTaskResult(task.sessionId)">
                    重新查询
                  </el-button>
                </div>
              </div>

              <!-- 接收端所有文件均已提交落盘后独立展示本地文件事实（不与传输终态或历史保存状态混淆） -->
              <div
                v-if="task.direction === 'receive' && task.localFileState && task.status !== 'completed'"
                class="mt-1.5 rounded bg-emerald-50/80 px-2 py-1 text-[11px] text-emerald-700"
              >
                本地文件：{{ task.localFileState === "saved" ? "文件已保存" : "已接收，已发起下载" }}
              </div>

              <!-- 目录冲突防覆盖后显示实际保存名 -->
              <div
                v-if="getRenamedFiles(task).length > 0"
                class="mt-1.5 rounded bg-blue-50/70 px-2 py-1 text-[11px] text-blue-700"
              >
                已自动重命名防覆盖：{{ formatRenamedSummary(getRenamedFiles(task)) }}
              </div>

              <!-- 历史记录写入失败可见提示与重试入口 -->
              <div
                v-if="task.recordSaved === false"
                class="mt-1.5 flex items-center justify-between gap-2 rounded bg-amber-50 px-2 py-1 text-[11px] text-amber-800"
              >
                <span class="truncate">历史记录保存失败：{{ task.recordError || "请重试" }}</span>
                <el-button size="small" link type="primary" @click="store.retrySaveTaskRecord(task.sessionId)">
                  重试保存
                </el-button>
              </div>

              <!-- 手机/浏览器默认下载完成后：图片缩略图预览 + 手动重新保存 + 一键存相册/分享 + 释放缓存 -->
              <div
                v-if="task.status === 'completed' && task.receivedFiles && task.receivedFiles.length > 0"
                class="mt-2.5 space-y-2 border-t border-slate-200/80 pt-2.5"
              >
                <!-- 收到图片的缩略图预览（手机端可点开大图或长按存相册） -->
                <div v-if="getImagePreviewList(task.receivedFiles).length > 0" class="flex flex-wrap gap-1.5">
                  <el-image
                    v-for="(imgUrl, imgIdx) in getImagePreviewList(task.receivedFiles).slice(0, 6)"
                    :key="imgIdx"
                    :src="imgUrl"
                    :preview-src-list="getImagePreviewList(task.receivedFiles)"
                    :initial-index="imgIdx"
                    preview-teleported
                    fit="cover"
                    class="h-14 w-14 rounded-lg border border-slate-200"
                  />
                </div>

                <!-- 批量操作按钮（多文件一次打包分享或逐个重下） -->
                <div class="flex flex-wrap gap-1.5">
                  <template v-if="task.receivedFiles.length === 1">
                    <el-button size="small" plain type="primary" @click="saveReceivedFile(task.receivedFiles[0])">
                      重新保存
                    </el-button>
                    <el-button
                      v-if="canNativeShare"
                      size="small"
                      plain
                      type="success"
                      @click="shareReceivedFiles(task.receivedFiles)"
                    >
                      存相册 / 分享
                    </el-button>
                  </template>
                  <template v-else>
                    <el-button
                      v-if="canNativeShare"
                      size="small"
                      plain
                      type="success"
                      @click="shareReceivedFiles(task.receivedFiles)"
                    >
                      全部存相册 / 分享 ({{ task.receivedFiles.length }})
                    </el-button>
                    <el-button size="small" plain type="primary" @click="saveAllReceivedFiles(task.receivedFiles)">
                      全部重新保存 ({{ task.receivedFiles.length }})
                    </el-button>
                  </template>
                  <el-button size="small" plain type="info" @click="store.releaseTaskMemory(task.sessionId)">
                    释放缓存
                  </el-button>
                </div>
              </div>
            </div>

            <!-- 收到的快捷文本 -->
            <div
              v-for="item in store.receivedTexts"
              :key="item.id"
              class="rounded-xl border border-blue-100 bg-blue-50/40 p-3"
            >
              <div class="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                <span>来自 {{ item.fromNickname }} ({{ item.fromIp }})</span>
                <el-button size="small" link type="primary" @click="copyText(item.text)">一键复制</el-button>
              </div>
              <pre class="m-0 whitespace-pre-wrap break-all font-sans text-xs text-slate-800">{{ item.text }}</pre>
            </div>
          </div>
        </section>
      </div>
    </main>

    <!-- 弹窗与抽屉 -->
    <RoomDialog v-model="roomDialogOpen" :initial-code="store.pendingRoomPromptCode" />
    <IncomingDialog />
    <HistoryDrawer v-model="historyOpen" />
    <TextDialog v-model="textDialogOpen" :target-peer="store.selectedPeer" @send="handleSendText" />
  </div>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { ElMessage, ElMessageBox } from "element-plus";
import { useTransferStore } from "@/store/transfer";
import {
  extractDroppedFiles,
  formatBytes,
  formatEta,
  formatSpeed,
  sanitizeRelativePath,
} from "@/utils/transfer/protocol";
import { getStorageCapability, triggerBrowserDownload } from "@/utils/transfer/file_writer";
import RoomDialog from "./components/RoomDialog.vue";
import IncomingDialog from "./components/IncomingDialog.vue";
import HistoryDrawer from "./components/HistoryDrawer.vue";
import TextDialog from "./components/TextDialog.vue";

const store = useTransferStore();
const route = useRoute();
const capability = getStorageCapability();
const canNativeShare =
  typeof navigator !== "undefined" && typeof navigator.share === "function" && typeof navigator.canShare === "function";

const roomDialogOpen = ref(false);
const historyOpen = ref(false);
const textDialogOpen = ref(false);
const isDraggingZone = ref(false);
const dragHoverPeerId = ref("");

const fileInputRef = ref(null);
const folderInputRef = ref(null);

watch(
  () => store.pendingRoomPromptCode,
  (code) => {
    if (code) {
      roomDialogOpen.value = true;
    }
  }
);

function handleGlobalPaste(event) {
  const activeTag = document.activeElement ? document.activeElement.tagName : "";
  if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;
  if (!store.selectedPeer) return;

  const clipboardData = event.clipboardData;
  if (!clipboardData) return;

  const files = Array.from(clipboardData.files || []);
  if (files.length > 0) {
    event.preventDefault();
    const entries = files.map((file, idx) => ({
      file: file.name ? file : new File([file], `screenshot_${Date.now()}_${idx}.png`, { type: file.type }),
      relativePath: null,
    }));
    store.sendFilesToPeer(store.selectedPeer, entries);
    return;
  }

  const text = clipboardData.getData("text/plain");
  if (text && text.trim()) {
    event.preventDefault();
    store.sendTextToPeer(store.selectedPeer, text);
  }
}

onMounted(() => {
  const initialRoom = typeof route.query.room === "string" ? route.query.room : "";
  store.init(initialRoom);
  window.addEventListener("paste", handleGlobalPaste);
});

onBeforeUnmount(() => {
  window.removeEventListener("paste", handleGlobalPaste);
  store.cleanup();
});

async function openNicknameEditor() {
  try {
    const { value } = await ElMessageBox.prompt("请输入便于同事识别的设备名称（例如：研发-小王 Mac）", "修改本机昵称", {
      inputValue: store.selfDevice.nickname,
      confirmButtonText: "保存",
      cancelButtonText: "取消",
      inputValidator: (val) => (val && val.trim().length > 0 ? true : "昵称不能为空"),
    });
    await store.changeNickname(value);
  } catch {
    // 用户取消
  }
}

let pendingPickerPeer = null;

function triggerFilePicker() {
  if (!store.selectedPeer) {
    ElMessage.warning("请先选择一台在线设备");
    return;
  }
  // 在切入手机系统相册前快照目标设备，避免选图期间列表短暂刷新导致 selectedPeer 为空而静默丢弃
  pendingPickerPeer = { ...store.selectedPeer };
  if (fileInputRef.value) {
    fileInputRef.value.click();
  }
}

function triggerFolderPicker() {
  if (!store.selectedPeer) {
    ElMessage.warning("请先选择一台在线设备");
    return;
  }
  pendingPickerPeer = { ...store.selectedPeer };
  if (folderInputRef.value) {
    folderInputRef.value.click();
  }
}

function handleFileInputChange(event) {
  const inputEl = event.target;
  const files = Array.from((inputEl && inputEl.files) || []);
  // 在读取完 FileList 后再清空 value，避免 iOS Safari 提前清空导致多选文件列表为空
  if (inputEl) {
    inputEl.value = "";
  }
  const targetPeer = store.selectedPeer || pendingPickerPeer;
  pendingPickerPeer = null;
  if (files.length === 0) return;
  if (!targetPeer) {
    ElMessage.warning("目标设备已离线，请重新选择设备后再发送");
    return;
  }
  const entries = files.map((file) => ({
    file,
    relativePath: file.webkitRelativePath ? sanitizeRelativePath(file.webkitRelativePath) : null,
  }));
  store.sendFilesToPeer(targetPeer, entries);
}

async function handleDropOnPeer(event, peer) {
  dragHoverPeerId.value = "";
  store.selectPeer(peer.id);
  const entries = await extractDroppedFiles(event.dataTransfer);
  if (entries.length > 0) {
    store.sendFilesToPeer(peer, entries);
  }
}

async function handleDropOnZone(event) {
  isDraggingZone.value = false;
  if (!store.selectedPeer) {
    ElMessage.warning("请先在左侧点击选择一台在线设备");
    return;
  }
  const entries = await extractDroppedFiles(event.dataTransfer);
  if (entries.length > 0) {
    store.sendFilesToPeer(store.selectedPeer, entries);
  }
}

function handleSendText(text) {
  if (store.selectedPeer) {
    store.sendTextToPeer(store.selectedPeer, text);
  }
}

async function copyText(text) {
  await navigator.clipboard.writeText(text);
  ElMessage.success("已复制到剪贴板");
}

function getImagePreviewList(receivedFiles) {
  return receivedFiles.filter((rf) => Boolean(rf.previewUrl)).map((rf) => rf.previewUrl);
}

function saveReceivedFile(rf) {
  if (!rf || !rf.blob) return;
  if (typeof rf.markDownloaded === "function") {
    rf.markDownloaded();
  }
  triggerBrowserDownload(rf.blob, rf.name);
}

function saveAllReceivedFiles(list) {
  list.forEach((rf, idx) => {
    setTimeout(() => saveReceivedFile(rf), idx * 350);
  });
}

async function shareReceivedFiles(list) {
  const validList = list.filter((rf) => Boolean(rf && rf.blob));
  if (validList.length === 0) return;
  try {
    const files = validList.map((rf) => new File([rf.blob], rf.name, { type: rf.mime || "application/octet-stream" }));
    if (navigator.canShare && navigator.canShare({ files })) {
      await navigator.share({ files, title: files.length === 1 ? files[0].name : `${files.length} 个文件` });
    } else {
      saveAllReceivedFiles(validList);
    }
  } catch (err) {
    if (err && err.name !== "AbortError") {
      saveAllReceivedFiles(validList);
    }
  }
}

function getRenamedFiles(task) {
  return Array.isArray(task.savedFiles) ? task.savedFiles.filter((item) => item.renamed) : [];
}

function formatRenamedSummary(list) {
  const shown = list
    .slice(0, 2)
    .map((item) => item.savedRelativePath || item.savedName)
    .join("、");
  return list.length > 2 ? `${shown} 等 ${list.length} 个文件` : shown;
}

function summarizeTaskFiles(filesMeta) {
  if (!Array.isArray(filesMeta) || filesMeta.length === 0) return "文件传输";
  const first = filesMeta[0].name;
  return filesMeta.length > 1 ? `${first} 等 ${filesMeta.length} 个文件` : first;
}

function taskStatusLabel(task) {
  if (task.status === "completed") {
    if (task.direction === "receive") {
      return task.deliveryMode === "saved" ? "已保存" : "已接收，已发起下载";
    }
    return task.deliveryMode === "downloaded" ? "对方已接收（已发起下载）" : "对方已保存";
  }
  const map = {
    waiting: "等待对方确认...",
    connecting: "正在建立极速通道...",
    transferring: "传输中",
    reconnecting: "通道切换续传中...",
    awaiting_ack: "等待对方确认...",
    unconfirmed: "结果待确认",
    paused: "已暂停",
    failed: "失败",
    cancelled: "任务已取消",
    rejected: "对方已拒绝",
    expired: "会话已过期",
  };
  return map[task.status] || task.status;
}

function taskStatusClass(status) {
  if (status === "completed") return "text-emerald-600";
  if (status === "failed" || status === "rejected") return "text-red-500";
  if (status === "unconfirmed" || status === "expired") return "text-amber-600";
  if (status === "cancelled") return "text-slate-400";
  return "text-blue-600";
}

function progressBarStatus(status) {
  if (status === "completed") return "success";
  if (status === "failed" || status === "rejected") return "exception";
  if (status === "paused" || status === "unconfirmed" || status === "expired") return "warning";
  return "";
}
</script>
