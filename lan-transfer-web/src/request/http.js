import axios from "axios";
import { ElMessage } from "element-plus";

const http = axios.create({
  baseURL: "/api",
  timeout: 15000,
  withCredentials: true,
});

http.interceptors.response.use(
  (response) => {
    const payload = response.data;
    if (!payload || typeof payload !== "object") {
      return payload;
    }
    if (payload.code !== 200) {
      const msg = payload.message || "请求失败";
      if (!response.config || !response.config.silentError) {
        ElMessage.error(msg);
      }
      return Promise.reject(new Error(msg));
    }
    return payload.data;
  },
  (error) => {
    const msg =
      error.response && error.response.data && error.response.data.message
        ? error.response.data.message
        : error.message || "网络请求异常";
    if (!error.config || !error.config.silentError) {
      ElMessage.error(msg);
    }
    return Promise.reject(error);
  }
);

export default http;
