import { createApp } from "vue";
import { thoughtStreamVersion } from "./ai-thoughts";
import "./style.css";
import StandaloneApp from "./standalone/StandaloneApp.vue";

createApp(StandaloneApp).provide("thoughtStreamVersion", thoughtStreamVersion).mount("#app");
