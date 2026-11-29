# 程序化角色动画

本项目演示如何用程序化动画将一段舞蹈适配到楼梯。首页展示原动画和多种适配结果。

## 文件夹结构

- `challenge/` 存放题目模板、动画资源和楼梯场景。
- `solutions/` 存放各个模型的解题结果。
- `grader/` 存放本地评测脚本。

## 运行方式

在仓库根目录启动本地服务器：

```bash
python -m http.server 8000 --bind 127.0.0.1
```

在浏览器打开 [本地动画对比页](http://127.0.0.1:8000/)。

如需运行打分，请安装 Python 3.8+ 和 Chrome、Edge 或 Chromium，然后在仓库根目录运行以下命令。将 `方案名称` 替换为列表中的名称。

```bash
python test.py --list
python test.py --方案名称
```
