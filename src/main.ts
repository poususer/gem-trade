import { createApp } from "vue";
import App from "./App.vue";
import { thoughtStreamVersion } from "./ai-thoughts";
import "./style.css";

const app = createApp(App);
app.provide("thoughtStreamVersion", thoughtStreamVersion);
app.mount("#app");
