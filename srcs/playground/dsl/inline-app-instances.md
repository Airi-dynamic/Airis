# 【DSL资源】独立应用实例

两个按钮来自同一段 HTML。点击第一处，再收起和展开标题。第一处继续显示原计数，第二处保留自己的数字。

~~~inline-app 点击计数
height: 120
---
<button id="count">已点击 0 次</button>
<script type="module">
  const button = document.querySelector("#count");
  let count = 0;
  button.onclick = () => { button.textContent = "已点击 " + ++count + " 次"; };
</script>
~~~

~~~inline-app 点击计数
height: 120
---
<button id="count">已点击 0 次</button>
<script type="module">
  const button = document.querySelector("#count");
  let count = 0;
  button.onclick = () => { button.textContent = "已点击 " + ++count + " 次"; };
</script>
~~~
