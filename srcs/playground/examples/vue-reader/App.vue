<script setup lang="ts">
import { computed, ref } from "vue";

const name = ref("Airi");
const greeting = computed(() => `hello, ${name.value}`);
</script>

<template>
  <output>{{ greeting }}</output>
</template>
