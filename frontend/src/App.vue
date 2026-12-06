<template>
  <div class="app-shell">
    <aside class="app-side">
      <h1 class="app-title">应急救援记录仪</h1>
      <nav class="nav-list">
        <RouterLink v-for="item in navItems" :key="item.path" :to="item.path" class="nav-item">
          {{ item.label }}
        </RouterLink>
      </nav>
    </aside>
    <main class="app-main">
      <header class="app-head">
        <span class="head-desc">救援队员离线记录出警任务、人员状态和装备消耗，回站后核对本机留存日志并上传指挥中心。</span>
      </header>
      <RouterView :key="$route.path" />
    </main>
  </div>
</template>

<script setup lang="ts">
const navItems = [{ label: "运营概览", path: "/" }, { label: "任务登记", path: "/mission" }, { label: "出动班组", path: "/team" }, { label: "伤员登记", path: "/casualty" }, { label: "装备消耗", path: "/supply" }, { label: "检伤分类", path: "/triage" }, { label: "区域管控", path: "/area" }, { label: "生命体征", path: "/vital" }, { label: "转运记录", path: "/transport" }, { label: "危险辨识", path: "/hazard" }, { label: "收队总结", path: "/debrief" }, { label: "通讯记录", path: "/comm" }, { label: "现场气象", path: "/weather" }, { label: "演练记录", path: "/drill" }, { label: "车辆检查", path: "/gear" }, { label: "车检交换", path: "/inspection-exchange" }, { label: "急救包清单", path: "/medkit" }, { label: "氧气余量", path: "/oxygen" }, { label: "队员定位", path: "/position" }, { label: "水源定位", path: "/hydrant" }, { label: "障碍物标记", path: "/barrier" }, { label: "出警简报", path: "/report" }]
</script>
