import js from "@eslint/js";
import pluginVue from "eslint-plugin-vue";
import globals from "globals";
import eslintConfigPrettier from "eslint-config-prettier";

export default [
  {
    ignores: ["dist", "node_modules"],
  },
  js.configs.recommended,
  ...pluginVue.configs["flat/recommended"],
  {
    files: ["**/*.{js,vue}"],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
        ElMessage: "readonly",
        ElMessageBox: "readonly",
      },
    },
    rules: {
      "vue/attribute-hyphenation": "off",
      "vue/attributes-order": "off",
      "vue/multi-word-component-names": "off",
      "vue/require-default-prop": "off",
      "vue/v-on-event-hyphenation": "off",
    },
  },
  eslintConfigPrettier,
];
