<script setup lang="ts">
import { arts, colors } from "./types";
import type { Card } from "./types";
defineProps<{ card: Card; buyable?: boolean }>();
</script>
<template>
  <button
    class="gemcard"
    :data-card="card.id"
    :class="{ afford: buyable }"
    :style="{
      backgroundImage:
        'linear-gradient(0deg,#071513 4%,transparent 95%),url(/art/' +
        arts[card.art] +
        '.webp)',
    }"
  >
    <span class="cardtop"
      ><b>{{ card.points || "·" }}<small v-if="card.points">分</small></b
      ><i
        v-if="card.bonus >= 0"
        class="jewel"
        :class="'c' + card.bonus"
        :title="colors[card.bonus]"
      ></i
    ></span>
    <span class="cardbase"
      ><strong>{{ card.name }}</strong
      ><span class="cost"
        ><template v-for="(n, c) in card.cost" :key="c"
          ><span v-if="n" :title="colors[c]"
            ><i class="dot" :class="'c' + c"></i>{{ n }}</span
          ></template
        ></span
      ></span
    >
  </button>
</template>
