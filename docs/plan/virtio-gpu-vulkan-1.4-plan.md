# virtio-gpu 的 Vulkan 1.4 实施与验收计划

目标是在 v86 的 **x86_64 Linux 客体**中，通过 Mesa Venus、virtio-gpu 和浏览器 WebGPU，向应用提供满足 Vulkan 1.4 核心规范的物理设备。应用验收使用 **3DMark06**，经 Wine 和 32 位 DXVK 的 Direct3D 9 路径完成默认计分测试。发布 Vulkan 1.4 的依据是核心要求和适用的 Vulkan CTS 结果。

**P0 已通过（2026-12-06）。** 从 `0937c5bde` 开始开发，制作了 Alpine 3.24.4 系统盘。Apple M1 Pro Metal 和 SwiftShader 上的两次独立启动中，客体 Venus（Vulkan 1.1.0）和 lavapipe（1.4.354）分别通过全部 27 个用例。故意失败以及返回 0 的提前退出均被宿主判为失败。设备与协议回归覆盖 15 组设备检查、17 个 Mesa 请求向量和 8 个回复向量。**P1 可行性审查已通过，进入 P2。** 结论适用于下文两种实测 WebGPU 配置。默认 Venus 设备继续公布 Vulkan 1.1.0。P2–P4、完整 Vulkan 1.4 CTS 和 3DMark06 仍待执行。[P0 镜像、设备身份和测试记录](../../tests/acceptance/venus/p0-baseline.json) · [2,328 项能力清单的生成与读取](../../tests/acceptance/venus/README.md)

## 起点与已知差距

应用经客体 Vulkan loader 选中 Mesa Venus ICD。Mesa 把命令写入 virtio-gpu 的 Venus 环。v86 的 Vulkan 模型解码并生成 VX 批次。浏览器中的 VX 执行器用 Naga 将 SPIR-V 转成 WGSL，在 WebGPU 上执行。Linux 的窗口呈现还经过 Mesa WSI 的回读和合成器。应在这条完整路径上读取结果。[设备架构和现有客体验证](../gpu-devices.md#venus-vulkan)

| 检查位置 | 当前事实 | 工程含义 |
| --- | --- | --- |
| 协议与客体协商 | capset 4，wire format 1，`vk.xml` 1.4.343，`VK_MESA_venus_protocol` specVersion 4。渲染模型报告设备 API 1.1.0 | Mesa 26.1.6 的 Linux 构建允许 1.4。客体设备版本受渲染器、驱动上限和协议 XML 共同约束。Venus 协议版本低于 3 会封顶 1.3，缺少 `KHR_synchronization2` 会封顶 1.2。当前已满足协议版本门槛。[capset](../../src/graphics_adapters/virtio_gpu/venus.js) · [协议表](../../src/graphics_adapters/virtio_gpu/venus_protocol.js) · [Mesa 版本上限](https://gitlab.freedesktop.org/mesa/mesa/-/blob/mesa-26.1.6/src/virtio/vulkan/vn_instance.h) · [Mesa 设备协商](https://gitlab.freedesktop.org/mesa/mesa/-/blob/mesa-26.1.6/src/virtio/vulkan/vn_physical_device.c) |
| 能力查询与创建设备 | 已提供 timeline semaphore、dynamic rendering 等扩展。模型的 `vkCreateDevice` 检查扩展名和基础 features，扩展的 feature 链仍需校验 | 让查询、启用、执行共用同一份实际能力，并分别测试核心和扩展入口。[设备信息](../../src/graphics_adapters/virtio_gpu/venus_device_info.js) · [设备模型](../../src/graphics_adapters/virtio_gpu/venus_vk.js) |
| 同步与资源 | 一个队列。已有 `vkQueueSubmit2` 和 `vkCmdPipelineBarrier2` 的处理路径，现有顺序执行和脏页回读承担部分可见性语义 | 用跨提交的读写依赖、等待中的回读、事件和 fence 唤醒后的数据验证 synchronization2。[命令模型](../../src/graphics_adapters/virtio_gpu/venus_vk_commands.js) |
| WebGPU 限制 | push constants 为 128 字节，已绑定描述符集为 4 个，图像数组为 256 层，每阶段 UBO 为 14 个。1.4 对应下限为 256、7、2048、15 | push constants、拆分的 sampler 和内部绑定也消耗资源。需在**同一管线**验证组合上限。还要验证动态数组下标、texel buffer、子组与格式支持。[VX 执行器](../../src/browser/glbridge/vx/vx_executor.js) · [现有语义差异 G-33 起](../gpu-deviations.md) · [Vulkan 各版本新增要求](https://docs.vulkan.org/spec/latest/appendices/versions.html) |

## 实施顺序

### P0　锁定基线，建立能判失败的客体测试

1. 固定 v86 提交、Mesa 客体包、Vulkan-Headers/XML、VK-GL-CTS release tag 和提交、Linux 镜像、浏览器版本及实际 WebGPU adapter/backend。在同一客体分别指定 Venus 和 lavapipe ICD，分别保存设备名称、驱动、物理设备 API、features、limits、formats、queue families。采集 WebGPU 实际创建的 `GPUDevice` 的 features 和 limits。记录宿主软件适配器和硬件适配器各自的结果。[现有客体运行器](../../tests/x64/linux_gpu.mjs) · [WebGPU 设备创建](../../src/browser/glbridge/webgpu_host.js)
2. 修正 x86_64 的 `venus` 场景。当前分支只等到 `STEP_VKTEST_DONE`，管道可能掩盖客体程序的退出码。先将用例输出落盘，再取原进程退出码。对两个 ICD 分别要求退出 0、每个预期用例恰好执行一次、结尾为 `VKTEST done 0 failures`，并核对设备身份。注入一次失败和一次提前退出，验证宿主运行器都返回非零。`vktest.c` 当前请求 1.1，保留该回归入口，另加能显式请求目标 API 并启用所测特性的入口。[vktest](../../tests/x64/vktest.c)
3. 建一张逐项清单，覆盖 1.0–1.4 所继承的强制特性、命令、格式位、limits、队列、内存和着色器要求。每行记规范条款、适用条件、当前值、Mesa 能见到的值、执行代码、用例 ID、最近证据。按核心强制、条件强制、可选以及应用额外要求标注。用 `vk.xml` 枚举入口、别名和结构体，再按规范补齐条件与行为。P0 退出条件是能从清单定位每个缺口，且能在真实客体重现 1.1 基线。[注册表 1.4.343](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.343/registry/vk.xml) · [规范的 features](https://docs.vulkan.org/spec/latest/chapters/features.html) · [规范的 limits](https://docs.vulkan.org/spec/latest/chapters/limits.html)

### P1　先验证 WebGPU 能否支撑 1.4 的硬性要求

优先在目标浏览器中做下列小实验。每个实验都要提交真实 GPU 工作并回读结果。将结果标为宿主原生支持、已验证的软件实现、或阻塞，附可单独运行的用例。

| 原型 | 要验证的问题与判据 |
| --- | --- |
| 资源绑定 | 将 Vulkan 的 set/binding 映射到宿主可用的 bind group，给 push constants 和拆分的 sampler 留出空间。一次 draw 从 7 个 set 与 push constants 字节 252–255 分别取不同值。再次更新一部分后验证旧值和新值。 |
| 纹理与描述符索引 | 尝试在创建 WebGPU device 时请求足够的数组层数。若采用纹理分片，在第 255、256 和 2047 层做采样、拷贝、视图和附件写回。用着色器运行时下标访问不同描述符，实测返回值。 |
| 着色器与子组 | 对 int8/int16 存储、scalar block layout、variable pointers、subgroup rotate/clustered 做 SPIR-V 小程序。窄类型用邻接字节检测覆盖，子组用多组输入检测各活动 lane 的结果及宣告的 subgroup size。验证 SPIR-V 1.6 输入和所启用的 capabilities。[Naga 转译入口](../../src/browser/glbridge/vx/naga/src/lib.rs) |
| 着色器寻址与内存模型 | 1.3 已要求 `bufferDeviceAddress` 和设备作用域的 Vulkan 内存模型。先用着色器根据缓冲内的设备地址访问另一块缓冲、加偏移并回写，再用覆盖原子顺序和可见性的针对性 CTS 检验模拟方案。地址表要跨合法的多次提交和快照保持一致。[1.3 强制项](https://docs.vulkan.org/spec/latest/appendices/versions.html) |
| 图形语义 | 单采样颜色附件的 dynamic rendering local read 需要读到规定时点的值。验证绘制顺序和附件映射。测试 Bresenham 线、large points、逐样本着色，以及项目当前有差异的 texel buffer 格式。采用拆 pass 或着色器模拟时同样做像素和覆盖率比较。 |
| 主机图像拷贝或第二队列 | 有图形队列的 1.4 设备要支持 `hostImageCopy` 或额外的 transfer-capable queue。优先验证现有单队列上的主机拷贝，覆盖 Venus 的 `vkCopyMemoryToImageMESA` / `vkCopyImageToMemoryMESA`、行距与布局。若选择第二队列，则验证双队列依赖、wait-before-signal 和内存可见性。[1.4 条件要求](https://docs.vulkan.org/spec/latest/appendices/versions.html) |

P1 的决策点是确定首发支持的浏览器和后端组合。如果强制行为没有正确实现路径，记录最小失败用例，维持该组合已经验证的设备版本。可继续交付已完成的扩展和 DXVK 里程碑。切换到宿主原生 Vulkan 渲染器将改变浏览器部署方式，需要另立设计。

#### 首轮 P1 实测与版本决策（2026-12-06）

**两个目标后端都维持 Venus 1.1.0。** 在 Chrome 158 的 Apple M1 Pro / Metal 与 SwiftShader / Vulkan 上，部分要求已有可运行的 WebGPU 原型。首轮使用的 VX 转译丢失了设备作用域的原子顺序，其单队列 Venus 模型也无法执行主机图像拷贝。此次验证足以否决这两个配置直接公开 Vulkan 1.4。[逐例结果](../../tests/acceptance/venus/p1-feasibility.json) · [双后端与单例复现](../../tests/acceptance/venus/README.md#p1-webgpu-feasibility-probes)

| 原型 | GPU 回读与发布影响 |
| --- | --- |
| 绑定组合 | 两端同一次 draw 验证了 7 个逻辑 set、15 个 UBO、拆分的 sampler 和 256 字节 push constants，第二次 draw 只更新最高 set 和 push 末尾 4 字节。保留客体已报告的 8 个 SSBO 时，当前溢出策略共需 12 个片元阶段存储绑定，两端 adapter 上限都是 10。 |
| 数组与动态索引 | Metal 原生提供 2048 层。SwiftShader 以 8 张 256 层纹理完成边界层的采样、视图、附件写回和跨分片拷贝，16 个采样绑定只够容纳两张这种完整逻辑视图。两端均验证了定长描述符数组的运行时动态一致索引。多视图组合及一般着色器重写仍待实现。 |
| 着色器 | 基础 SPIR-V 1.6 着色器经实际 VX/Naga 转译并回读。窄整数、标量布局、变量指针、子组 rotate 与 clustered 的定向夹具在当前转译路径遇阻。同组的手写 WGSL 验证了窄写保护相邻字节、标量偏移、指针选择和活动 lane 的子组结果。 |
| 寻址与内存模型 | 两个目标缓冲的 64 位地址表原型通过跨提交和序列化后重建测试，含加法进位与宿主绑定换位。真实物理指针 SPIR-V 的 VX 翻译仍失败。带设备作用域 acquire/release 的程序和 relaxed 对照生成相同 WGSL，跨工作组的可见性没有实现保证。[WGSL 内存语义](https://www.w3.org/TR/WGSL/#memory-semantics) · [Vulkan 各版本要求](https://docs.vulkan.org/spec/latest/appendices/versions.html) |
| 图形 | 单采样颜色附件拆 pass 后按顺序读取和重映射、Bresenham 线、大点扩展、4 种 texel buffer 格式均通过像素或字节对照。4× 逐样本着色可原生回读。SwiftShader 的原生线在两个逆向样例出现端点差异。 |
| 主机拷贝与队列 | 两端的 WebGPU staging 均能按不同的行距、层距双向拷贝。Venus 协议用例实际创建并绑定图像，布局转换和两个 MESA 拷贝命令均返回 `VK_ERROR_FEATURE_NOT_PRESENT`，设备只有一个队列。 |

从修正路径的 Alpine 系统盘分别在两端启动，Venus 1.1.0 和 lavapipe 1.4.354 各通过 27 项。Venus 缺少 `VK_KHR_vulkan_memory_model`，客体不能启用这组定向 CTS 所需的设备作用域特性。当时已固定 4 个消息传递与读写排序用例，初始 P1 未运行这些 CTS。原型地址表的序列化也仍需通过 v86 客体快照验收。[定向 CTS 清单](../../tests/x64/vulkan-cts/p1-memory-model.txt)

#### 设备作用域 acquire/release 最小原型

分阶段 WebGPU 原型将发布前的访问、写入 guard、观察 guard、观察后的访问放入同一提交内的有序 compute pass。每个 pass 运行 8 个工作组，每组 32 个调用，伙伴通过运行时索引访问普通 `u32` payload。在 Metal 和 SwiftShader 上，消息传递与先读后写各测了原子 RMW 和 fence 两种形式。每种形式的 256 个调用均满足预期。故意把发布前的 payload 操作移到观察之后，每种形式都检出 128 个顺序错误。[独立探针与测试说明](../../tests/glbridge/venus_p1/spirv/README.md)

Venus 实验路径接收客体提交的 SPIR-V，针对有界、无循环、仅用存储缓冲的计算着色器，按顺序运行虚拟调用并重建调用 ID。物理 GPU 只执行一个调用，调用体之间用 `storageBarrier()` 分隔。它提供了该子集的一种合法执行顺序。并行吞吐量、任意着色器、跨阶段同步和面向应用的设备作用域支持仍需独立验证。只有定向 CTS 运行器显式启用这个模式，默认设备仍报告 Vulkan 1.1.0。[版本固定与复现命令](../../tests/acceptance/venus/README.md#device-scope-compute-experiment) · [验收记录](../../tests/acceptance/venus/p1-device-scope.json)

以 Alpine x86_64 的 Mesa Venus 运行 Khronos `vulkan-cts-1.4.7.1` 原始用例，Metal 和 SwiftShader 各 4/4 Pass。每端的 VX 渲染器均执行了 800 次串行分派（4 个用例，每例提交 4 次，每次 50 个分派）。同一客体和 CTS 二进制在默认 Metal 配置下得到 4 个 `NotSupported`，实验分派为 0。验收同时核对设备身份、客体退出码、完整 QPA 和实际执行次数。[客体测试记录](../../tests/acceptance/venus/p1-device-scope.json)

#### P1 复审结果（2026-12-06）

**通过可行性审查，可进入 P2。** 目标路径为 Alpine x86_64 → Mesa Venus → virtio-gpu → VX → WebGPU。Chrome 158 在 Apple M1 Pro 硬件和 SwiftShader 回退适配器上分别执行了全部原型。每端 43 项浏览器探针中，38 项取得预期回读，5 项复现预期限制；另用同一系统盘实际启动客体，验证驱动提交、回读和恢复。Metal 只标识第一组测试的浏览器后端。[分类、原始报告散列和客体验收记录](../../tests/acceptance/venus/p1-review.json) · [复现命令](../../tests/acceptance/venus/README.md#p1-feasibility-review)

| P1 审查项 | 实测覆盖与适用范围 |
| --- | --- |
| 描述符与 push constants | 根据着色器实际使用的资源重排 set/binding。按阶段保留直接绑定，将部分 UBO 与 push 数据合入一个缓冲。两端一次 draw 同时使用 7 个 set、15 个 UBO、8 个可写 SSBO、拆分的纹理与 sampler、256 字节 push。第二次 draw 更新最高 set 和最后 4 字节。两次客体 compute 分派还与同机 lavapipe 分别核对了 32 个输出字。宿主只有 8 个 storage 槽时，尺寸合适的 UBO 可打包进 uniform；15 个 UBO 全为 64 KiB 时，现有实现需要第 9 个 storage 槽。两端均提供 10 个。严格 8 槽设备保留为负例。 |
| 纹理与描述符索引 | 在 256 层配置上，将逻辑层平铺到物理纹理的层与二维坐标。16 个绑定覆盖 16 张各 2048 层的单 mip、无过滤 R32_UINT 视图，检查了边界层、更新和重绑定等 320 个 texel。另测数组附件写回和边界拷贝、UBO/SSBO 数组的动态读写、显式 LOD 的纹理与 sampler 动态选择。完整尺寸、过滤、mip 和其他格式仍须逐项验证。 |
| 着色器与子组 | 实际 SPIR-V 转译并回读了 8/16 位存储与运算、scalar block layout、variable pointers、subgroup rotate 和 clustered。组合用例在 set 6、binding 9 对同一字的相邻字节并发写回，核对溢出和保护字节。适用范围由转译器支持的指令、布局和控制流决定。 |
| 设备地址与内存模型 | 客体着色器用 64 位地址加偏移并跨低 32 位进位，在两块真实分配间读写，第三次提交在整机快照恢复后执行。设备作用域的四个原版 CTS 在每端均为 4/4 Pass、800 次实际分派。另测有界循环、单调用工作组的控制屏障，以及显式相邻 render pass 之间的片元发布与观察。地址原型限于两个地址分配和对齐的 32 位计算访问；任意别名、同一 draw 内的一般片元同步仍待实现。 |
| 图形 | 复跑单采样颜色附件有序 local read、Bresenham 线、大点、4× 逐样本着色及 4 种 texel buffer 格式；逐像素或逐字节比较。后续需把原型推广到适用的格式、着色器和渲染状态组合。 |
| 主机拷贝或额外传输队列 | 采用独立传输队列族。客体向族 1 先提交等待，族 0 的无关工作仍可完成；timeline 和 binary semaphore 跨队列交接后，fence 与 64 字节结果均正确。独立的 RGBA8 主机拷贝原型验证了有效像素，行和层填充的 88 字节在 Mesa Venus 与 lavapipe 之间存在差异，继续关闭该可选特性。 |

这些结果覆盖 P1 计划中的代表性场景。P2/P3 仍需统一实验配置、处理超出原型范围的合法输入，并验证组合行为，包括活动查询期间的绑定更新、跨资源别名和完整着色器内存语义。默认设备版本、完整 CTS 与 3DMark06 的放行条件按 P3/P4 执行。[客体用例和单例入口](../../tests/acceptance/venus/README.md#p1-feasibility-review)

### P2　补齐 1.2、1.3 语义，贯通 DXVK 的首条渲染路径

1. 按 P0 清单实现 `GetPhysicalDevice*2`、各版本 feature/property 链与创建设备校验。分别覆盖核心结构、等价的扩展结构、枚举计数和不足容量的返回值。测试合法地请求不支持的特性或扩展，检查规范规定的 `VkResult`。按清单核对协议生成物。需要增加线格式时从固定 Mesa 源重新生成设备端与测试编码器，用 Mesa C oracle 交叉检查。[生成器](../../tools/venus_protocol_gen.mjs) · [C oracle](../../tools/venus_oracle/oracle.c)
2. 分别闭合 1.2、1.3 的强制清单。1.2 先打通 timeline、核心与扩展别名、查询和资源布局。1.3 接入设备地址与内存模型，再验证 synchronization2 的 barrier/submit/event、copy commands2、扩展动态状态、dynamic rendering 及 SPIR-V 路径。使用计算写入→图形读取→transfer 回读，以及 GPU 写入→客体 fence→CPU 读取的用例验证顺序。每完成一级，用开发配置从客体核对该物理设备版本，并跑该级对应的定向 CTS。
3. 建立 **DXVK 2.4 x32 + 3DMark06** 用例，补齐该版本需要的 `VK_EXT_robustness2`、`nullDescriptor`、`robustBufferAccess2` 等能力。P2 的应用验收点是用 DXVK 的 `d3d9.dll` 在 Venus 上跑完首个图形场景 Return to Proxycon，取得有效 FPS 和实际渲染帧，并从日志核对所选设备。随后在 1.4 候选配置上执行文末的完整计分验收。[DXVK 2.4](https://github.com/doitsujin/dxvk/releases/tag/v2.4) · [该代驱动要求](https://github.com/doitsujin/dxvk/wiki/Driver-support/f5af9c51227a8fc1fd41d62e88af2ff6820b9513)

#### P2 当前验收记录

Alpine 客体已通过 timeline、synchronization2、copy commands2、扩展动态状态、独立深度与模板布局，以及多视图的定向上游用例。多视图的 4× RGBA32Float 路径将颜色分量分配到四张 4× R32Float 纹理，保留原生采样位置和完整的 32 位浮点精度。当前覆盖单个逻辑目标的 resolve；多颜色目标、混合和 alpha-to-coverage 的组合仍待验证。

两种 WebGPU 后端分别通过 27 项 maintenance4、1 项预创建图像内存需求、17 项整数点积、7 项子组规模、6 项终止调用、6 项深度钳制、4 项 QueueFamily 内存模型和 3 项空图像描述符 CTS。实验性的 scalar block layout 也让两端通过了 3 项空缓冲区 CTS。设备地址实验验证了同一 dispatch 内物理指针和普通标量 SSBO 的双向别名、256 字节动态偏移、快照恢复和 Vulkan transfer 回读。两个后端都验证了计算强 CAS，以及片元 QueueFamily、Device relaxed 原子操作跨绘制的可见性。通用设备作用域同步、着色器指针操作和完整 robustness2 仍待补齐。

两个后端各通过 5 项 4× 逐样本着色、5 项图像鲁棒性、7 项基础几何着色、4 项精确遮挡、4 项镜像钳制和 1 项整图元裁剪距离上游 CTS。镜像钳制另有 1 项需要独立计算队列，按原测试报告跳过。对齐的 2D BC1 RGBA、BC2、BC3 均通过 Alpine 客体绘制回读。WebGPU 回读验证了原始 helper 调用与 demote 后的查询，以及固定存储数组原子操作的两个范围约束。[实验结果](../../tests/acceptance/venus/p2-progress.json)

两个 WebGPU 后端的 Vulkan 1.2 候选均由 Venus 协商到 1.2.0，各通过 4 项核心客体测试和 15 项上游 CTS。1.3 候选真实协商到 1.3.0，两端各通过 7 项核心客体测试、3 项 SPIR-V 1.6 上游 CTS 和 7 项组合 CTS。组合测试验证了设备作用域 acquire/release、扩展动态状态、物理指针访问、图像鲁棒性、整数点积、工作组零初始化与 demote。独立实验另各通过 8 项 non-semantic CTS 和 3 项 demote CTS，后者每端验证了 64 次带 helper 查询的实际绘制。默认设备仍报告 1.1.0。[Vulkan 强制能力](https://docs.vulkan.org/spec/latest/chapters/features.html#features-requirements) · [核心版本差异](https://docs.vulkan.org/spec/latest/appendices/versions.html)

补齐 DXVK 固定请求的 `textureCompressionBC` 后，Metal 上 25 项上游 CTS 通过，覆盖全部 16 种 Vulkan BC 格式、非二次幂 mip、线性 blit 和压缩图像拷贝。原版 3DMark06 要求最大点大小至少为 64 像素。候选通过 GPU 扩展点图元，两种 WebGPU 后端均通过 7 项点大小和 `PointCoord` CTS，以及 6 项 scaled 顶点格式 CTS。[P2 复测入口](../../tests/acceptance/venus/README.md#p2-vulkan-capability-and-application-gate)

P2 已通过。原版 32 位 DXVK 2.4 在 Alpine 上选择 Vulkan 1.3.0 Venus 并经 WebGPU 完成 3DMark06 Return to Proxycon。原始 `.3dr` 在 1280×1024、无抗锯齿、Optimal 纹理过滤下记录了 1.787344456 FPS。复核了机库和 Deck 5 走廊的两帧实际画面。宿主共处理 288,219 条绘制命令和 3,467 批 VX 工作，Venus 命令处理和 WebGPU 绘制均无错误。运行时记录了边框采样回退到边缘钳制，以及未绑定顶点槽按零值读取。[P2 验收记录](../../tests/acceptance/venus/p2-progress.json)

### P3　完成 1.4 核心、资源上限和恢复语义

把 P1 的实现接入 Venus 资源、管线、命令模型和 VX。逐项补齐 1.4 新提升的功能与旧版本现在必须提供的能力，覆盖 maintenance5/6、push descriptor、dynamic rendering local read、子组、索引、线光栅化、主机拷贝或队列方案。按规范条件处理 depth/stencil、MSAA local read 等可选范围。对每个新增格式校验 format features、image format properties、实际创建、传输和对应的采样、存储或渲染用途。[版本差异与条件](https://docs.vulkan.org/spec/latest/appendices/versions.html)

新增对象、资源映射、在途提交或 VX 操作码时，同步维护快照的保存、恢复与旧数据读取。启用 1.4 的客体只在满足同一组已保存能力的宿主上恢复。不兼容时给出可识别的恢复失败。测试旧 1.1 快照、相同能力宿主上的 1.4 快照、等待未完成时的恢复。重放后检查像素、内存和 timeline 的值。Linux Venus 与 Android gfxstream 共用模型，应按前端可编码、可执行的能力分别公布版本并回归 gfxstream。[快照实现](../../src/graphics_adapters/virtio_gpu/venus_state.js) · [gfxstream Vulkan 前端](../../src/graphics_adapters/virtio_gpu/gfxstream_vk.js)

P3 退出条件是所有强制项和已触发的条件项都有实现及行为证据。用显式选择的 1.4 候选配置跑全套 CTS，保持普通配置的版本与已验收能力一致。这样 CTS 能覆盖 1.4 分支，也能检验较低能力宿主的回退路径。

#### P3 验收通过（2026-12-20）

显式启用 1.4 的 Alpine Venus 在 Chrome WebGPU Metal 上跑完原版 Vulkan CTS 1.4.7.1 的 vk-default。16 个分片使用同一运行时和配置，去掉 345 次重复执行后逐项核对了 3,215,124 个 ID。387,249 项通过，2,827,875 项由 CTS 报告 NotSupported，失败和警告均为零。24,196 个必过项全部通过。每个分片均完成快照恢复，timeline 到达 3。独立 QPA 审计与合并结果一致。[验收数据](../../tests/acceptance/venus/p3-progress.json) · [未支持原因明细](../../tests/acceptance/venus/p3-support-review.json)

本轮使用 Mesa 26.1.6 的 v86 专用候选补丁，在候选 ICD 中将 conformanceVersion 从 1.4.0.0 调整为 1.4.7.1，并标明 release candidate。该字段与完整测试使用同一构建。默认 Venus 仍为 1.1.0。P4 的发布组合、WSI 和正式认证不在本次结论内。

#### P3 开发与分阶段验证历史

以下待验证项和中断记录反映各次开发构建，当次结果保留用于追溯。最终候选以本节上方的完整验收为准。

独立配置已覆盖 256 字节 push constants、maintenance6 的推送描述符与更新模板、单采样颜色 local read、8 位索引和 primitive restart、单调用子组的 rotate、shader expect/assume、队列优先级查询和客体的 map/unmap2。补齐线性 RGBA8 传输图像的映射与读回后，32 项首实例间接绘制 CTS 通过。Alpine 客体在支持 2048 原生层的宿主上创建了完整的 2D 数组视图，并与 lavapipe 对照了六个边界层的传输结果。快照回归覆盖旧快照、实验能力不匹配，以及恢复后继续等待 timeline 再重放描述符和常量。[定向验收和复现入口](../../tests/acceptance/venus/README.md#p3-vulkan-14-development-coverage) · [测试结果](../../tests/acceptance/venus/p3-progress.json)

两个 WebGPU 后端分别通过了完整的 76 项 monolithic 推送描述符 CTS。Metal 另通过 23 项 texel buffer CTS，覆盖格式转换、读写、查询大小和 R32 整数原子操作，并通过 11 项 maintenance5 查询测试。阵列转译单测覆盖固定数组运行时选择的读写。快照回归核对恢复后的 texel buffer 格式与绑定范围。

两个后端分别通过了 8 项采样器 LOD 偏移、8 项直接绘制实例除数、69 项附件载入与保存，以及 8 项管线级鲁棒性 CTS。LOD 上限为 14，覆盖片元及计算着色器。实例除数测试使用 `firstInstance=0`，间接组依赖可选的 `VK_KHR_draw_indirect_count`。附件测试覆盖颜色、D16、S8、D24S8 和整数 MSAA 解析。鲁棒性用例覆盖整数边界采样和短绑定范围内的 32 位嵌套数组。描述符回归还核对了循环内定长缓冲区数组的读取和写入。

两个后端均通过单采样和 4× MSAA 的 Bresenham 线表、线带 CTS，以及 34 项 8 位 4:2:0 YCbCr 转换和传输 CTS。浏览器回归逐像素验证了 8/16/32 位索引线带的 primitive restart。真实 Alpine 快照保存了两个平面和未完成的 timeline 等待，恢复后逐字节校验读回，并验证不兼容的能力配置会被拒绝。定长描述符回归覆盖独立图像和采样器、UBO、SSBO 原子及数组长度、存储图像读写。140 项 f32 浮点控制 CTS 覆盖绝对值、取负、复制、有序比较、最小值、最大值和钳制。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

浮点四则运算改为显式计算符号、尾数和舍入，并覆盖向量乘标量。两个后端各通过 213 项 f32 CTS，10 项依赖显式 RTE 的用例报告 `NotSupported`。Metal 通过 224 项原生 f16 和 f16/f32 转换 CTS，另有 6 项显式 RTE 用例报告 `NotSupported`。浏览器对照验证了溢出、次正规数、有符号零和 NaN。描述符回归验证了编号 127 的 18 元素 UBO，包括布局压缩及超出原生绑定数的 UBO 共用缓冲区。8/16 位整数计算回归覆盖了向量加法、乘法及符号扩展。点大小上限 256、粒度 0.125 的独立配置在两个后端各通过 8 项 CTS。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

融合乘加保留完整乘积并在相加后统一舍入。两个后端各通过 8 项新增 f32 CTS，Metal 通过 8 项新增 f16 CTS。位模式回归覆盖中间乘积溢出后抵消和只舍入一次的情况。两个后端各通过 10 项计算阶段 variable pointers CTS，并验证了负偏移、分支写入和指针合流。两个后端各通过 16 项纹理 gather 偏移 CTS 和 32 项单调用 clustered subgroup reduction CTS。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

GPU 时间戳使用 WebGPU 查询集，保留 64 位结果。两个后端各通过 107 项 CTS，分别完成 214 次 GPU 时间戳写入，覆盖图形、计算和传输队列。渲染通道内的查询在通道结束后写入，保留原通道的附件和查询状态。计算阶段 variable pointers 各通过 11 项 CTS。浏览器回归覆盖循环中交换两个指针、循环出口的指针合流以及同工作组内两次调用经屏障交换数据。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

平方根使用整数尾数计算和一次舍入。两个后端各通过 30 项 f32 平方根 CTS，Metal 另通过 30 项 f16 平方根 CTS，覆盖计算、顶点和片元阶段。两个后端的浏览器测试还验证了 8/16 位整数向量的取负、移位、按位运算和有符号取模。Alpine 的 1.3 整机快照通过复测，恢复后两平面数据保持一致，timeline 到达 3，不兼容配置被拒绝。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

七组描述符布局在实验配置中验证了每阶段资源上限 200 和跨组布局的 90 个 UBO、96 个 SSBO、144 个存储图像。布局测试保留了 15 个实际访问的 UBO 和 8 个实际写入的 SSBO，并将其余槽位设为对所有着色阶段不可见。两个后端还验证了将 13 个逻辑存储描述符映射到 8 个 WebGPU 存储绑定，覆盖固定只读 SSBO 和绑定号 127 的 uniform texel buffer 数组。

两个后端各通过 298 项图形可变指针 CTS，覆盖顶点阶段读取和片元阶段读写、指针参数、返回值、空指针、数组和结构体。浮点回归增加了倒数平方根、浮点余数和取模，以及点积、向量与矩阵乘积的位模式对照。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

计算阶段已验证定长与运行时 SSBO 打包及原子回写，覆盖重绑定、空尾数组和越界读取。两个后端各验证了 12 个运行时片元描述符、整数像素和两次绘制之间的回写。Alpine 的七组布局同时使用 15 个 32 KiB UBO 和 8 个可写运行时 SSBO，Venus 与 lavapipe 两次分派后各核对了 32 个字。片元可变指针新增 `OpArrayLength` 和标量或向量的 `OpCopyMemory`，两端各复跑通过 298 项图形指针 CTS。两个后端各通过 156 项 f32 CTS，Metal 另通过 156 项 f16 CTS，覆盖舍入、取小数、符号与 32 位整数指数缩放。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

顶点的只读打包和片元的可写打包可在同一管线使用不同 WebGPU 缓冲区。两个后端验证了共享 push constants、片元回写、同类型同范围 SSBO 别名重绑定，以及原始存储路径下重叠的 8/16 位计算 SSBO。片元可变指针新增 32 位原子读写。新增的浮点 CTS 覆盖角度转换、step、smoothstep 和 mix。格式回归验证了 A1B5G5R5 的传输、清除和打包格式间的原始位复制。合并实验配置在真实 Alpine 客体上完成 Vulkan 1.3 定向 CTS 与整机快照复测。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

两个 WebGPU 后端验证了计算阶段 `uint` 和 `float` 可写视图的部分重叠，两种视图保留各自的运行时数组长度。图形回归覆盖同一分配中顶点读取与片元写入的不同范围，以及两个片元并行写入同一个 SSBO 字内的不同 8 位字段、16 位字段写入和运行时数组长度。支持 `texture-formats-tier2` 的主机通过六种 R8/R16 存储图像格式的 12 项定向 CTS。合并配置启用这六种格式后，快照复测保留了两张 YCbCr 平面、12 字节回读和待处理时间线值。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

片元阶段可以合并同类型可写别名和不同类型的部分重叠 SSBO。后者按各视图范围计算运行时数组长度，计算着色器同时写入存储图像时也可使用该路径。同一次绘制的普通顶点读取可以在重叠的片元写入之前取值。对同一个 Vulkan 描述符，两个阶段使用独立的 WebGPU 绑定。窄整数测试覆盖顶点到片元的 16 位数据，以及 4 个字节、2 个半字和 32 位字之间的位重解释。合并配置通过 22 项存储图像 CTS。快照新增 R8、R16 SNORM 清除值回读。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

两个 WebGPU 后端验证了片元阶段 UBO 与可写 SSBO 的部分重叠，以及计算阶段 uniform texel buffer 读取和 storage texel buffer 原子操作与 SSBO 共用字节。窄整数片元测试覆盖 std140 结构体数组的整结构读取和混合 8/16 位 push constants。Alpine 的 Vulkan 1.3 合并配置通过 38 项存储图像 CTS。快照恢复逐字节核对了 RG8/RG16 的八种 UNORM、SNORM、UINT、SINT 格式和原有的 YCbCr、R8/R16 SNORM 数据。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

Venus Vulkan 1.3 验证了同一次绘制的设备作用域顶点 release 和片元 acquire。合并配置新增 16 位、32 位索引、负的 base vertex、顶点缓冲和不同范围的重叠 SSBO。测试覆盖带顺序语义的读改写，以及独立内存屏障配合 relaxed 原子操作。浏览器另验证了 8 位索引。当前路径使用直接描述符绑定、无 primitive restart 的三角形列表、可暂停的渲染通道和单向同步。[测试入口](../../tests/acceptance/venus/README.md#p3-vulkan-14-development-coverage)

相同创建参数的 optimal 图像在绑定到同一内存偏移时共享底层纹理。客体验证别名的传输可见性、同一 mip 的不相交区域复制、独立偏移和销毁一个句柄后的回读。RG16 SFLOAT 加入后，合并配置通过 40 项存储图像 CTS。快照验证别名图像的待处理传输，并核对 RG16 SFLOAT 的负零和次正规值。计算窄整数回归增加 scalar 布局的 8/16 位 push constant 数组，以及低于 WebGPU 字长且无绑定压力的 SSBO 范围。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

线性传输把图像的行距和偏移直接映射到共享缓冲内存。测试使用行距不同的 RGBA8、R8 图像和一个缓冲区，检查跨格式回读、局部复制和行填充。设备作用域同步新增片元到后续三角形顶点的反向路径，两个三角形来自同一个 Vulkan 绘制。计算回归使用两个工作组按 6 字节步长整结构复制 8/16 位成员。加入 RGB10A2 UNORM 和 UINT 后，存储图像定向 CTS 为 44 项。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

两个 WebGPU 后端通过了可变格式 optimal 图像别名测试。通过一个句柄的 sRGB 视图清除指定 mip 和层，再从另一个句柄回读并核对相邻子资源。计算测试验证设备作用域强 CAS 的 acquire-release 成功路径和 acquire 失败路径。窄整数回归验证 8/16 位字段与矩阵数组混排，从行主序 push constant 复制到列主序 SSBO 时保留填充字节。B10G11R11 UFLOAT 加入后，合并配置通过 46 项存储图像定向 CTS，同配置 Vulkan 1.3 快照恢复核对了该格式的清除值。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

两个后端通过了带显式视图格式列表的 4× MSAA 图像别名回归，分别解析共享分配的两层并核对独立偏移。设备作用域 CAS 验证含嵌套结构与向量数组的 SSBO，四项 P1 设备作用域 CTS 也通过复测。两端的窄整数测试覆盖矩阵列和元素的动态索引、两种主序之间的读取与回写，以及片元阶段通过可变指针执行强 CAS。合并配置通过 66 项存储图像 CTS，其中 20 项验证 2D 数组与 3D 图像。19 项 maintenance5 CTS 包含新增的 RGBA8 一维与三维图像双向复制。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

可写描述符打包可以分段执行 4× MSAA 渲染通道。渲染器在分段之间保存附件，在 Vulkan 通道结束时解析颜色，并合并跨分段的原生和精确遮挡查询结果。两个 WebGPU 后端通过了 12 个可写描述符的回写、部分解析区域外像素的保留及遮挡计数。Alpine 客体复测了动态渲染暂停和继续后的实际像素，69 项附件载入和保存 CTS 通过。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

两个后端通过了有符号强 CAS、原子最小值和带设备作用域内存操作数的结构复制。计算回归在一个物理 WebGPU 工作组中依次执行四个 Vulkan 工作组，每组四个调用，覆盖入口块的设备作用域 release 屏障，并核对控制屏障后的共享内存、存储缓冲区和先前工作组的原子标记。四项设备作用域 CTS 复测通过。线性图像共享缓冲分配的路径新增 mip 与数组层布局，并验证了跨格式回读、逐层更新和填充字节。合并配置快照恢复保留了等待中的 mip 1、数组层 1 回读。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

两个 WebGPU 后端的合并配置快照验证了双平面线性 YCbCr 图像在非零内存偏移处与缓冲区共享字节。测试覆盖缓冲区写入色度、亮度行填充和亮度平面向单平面 R8 图像复制。合并配置通过 34 项 YCbCr、8 项宽点和 32 项 indirect first instance CTS。固定点大小为 1 且片元着色器无需 PointCoord 时走原生点绘制，其余宽点仍使用扩展路径。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

计算回归验证了分支汇合后的设备作用域 release store 和 acquire load。两种后端都核对了 16 次跨调用数据交换。无控制屏障的分支内同步可以在同一个虚拟工作组内逐调用执行，保留该组的共享数据。2×2 工作组的客体回归验证了 12 次分支内 acquire 对共享内存和 SSBO 的可见性。optimal 别名覆盖 BC1、BC2、BC3 的跨句柄采样、并发队列共享的双平面 YCbCr、存储格式快照回读和同一 mip 内不相交区域的 host copy。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

两种后端通过了分支内 acquire/release 与汇合控制屏障混用的计算回归。渲染器分阶段重放每个工作组，并恢复每个调用的标量局部变量。独立绑定的 optimal YCbCr 平面通过 R8、RG8 兼容图像读写，12 字节跨句柄回读在快照恢复后通过。补丁版 Mesa ICD 用紧密排列的回复逐行写回应用缓冲区，两端均保留了 host copy 用例的 88 字节填充。跨阶段路径新增 indirect draw，覆盖带负顶点偏移的索引绘制和一次绘制中相邻三角形的片元到顶点同步。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

加强后的客体用例验证了屏障后的跨 lane 读取。渲染器在实际 SPIR-V 着色器主体切分阶段，在调用间保存跨屏障的 SSA 值，支持同一工作组内所有调用选择相同分支的条件屏障。两个 WebGPU 后端的 Venus 都核对了 16 个保留值与 24 次相邻 lane 读取。对不同标记字的双向图形同步，两端均读到顶点发布的 23 和片元返回的 77。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

两种后端的单次绘制用同一 SSBO 标记执行设备作用域强 CAS，核对 6 个顶点和 4 个片元的原子序号及发布值。这条回退路径按顶点和像素分开 WebGPU pass，仅覆盖单采样三角形。YCbCr 定向清单扩至 68 项，覆盖独立绑定的两平面与三平面图像、R8/RG8 视图和独立图像别名。启用独立计算队列后，两个 WebGPU 后端均为 68/68 Pass。硬件后端在一次客体启动中验证同步、88 字节 host copy 填充、4 项设备作用域 CTS 和快照。CTS 在两个计算队列族共执行 1600 次 dispatch。两端快照恢复后的 Venus 均报告 1.3.0，时间线推进到 3。[定向验收结果](../../tests/acceptance/venus/p3-progress.json)

在显式启用 `GPU_VENUS_CORE14=1` 的硬件 WebGPU 配置上，Alpine 中的 Mesa Venus 已协商到 Vulkan 1.4.0。客体的 13 项着色器预检全部通过，包括此前缺失的 11 项。定向 CTS 已覆盖缓冲描述符动态索引 18 项、图像与 texel buffer 索引 30 项、标量布局 22 项、窄整数 18 项和存储图像 90 项。上游六项 1.4 功能与限制检查通过，片元和计算阶段的 31 项子组 CTS 也通过。两个阶段均使用单 lane 子组，独占扫描按操作和原始标量位宽生成单位元。[定向验收记录](../../tests/acceptance/venus/p3-progress.json)

在同一 1.4 配置下，点、线和三角形列表的双向设备作用域回归分别核对了 4、8、10 个唯一原子票号、发布值与片元颜色。完整虚拟机快照恢复后，Venus 仍报告 1.4.0，等待中的提交推进时间线到 3。通用跨阶段同步仍需覆盖当前单采样列表、直接绑定、有限循环与调度预算以外的行为。资源别名、浮点精度模式与未覆盖的着色器组合仍须按完整 mustpass 验证。默认设备继续报告 1.1.0。P3 以相同构建和配置下的全量 CTS 结果作为提交条件。[验收入口](../../tests/acceptance/venus/README.md)

新增 FloatControls2 的 16 种单参数超越函数特殊值处理，以及长度、距离、归一化、叉积与反射的运算展开。算术辅助函数通过 pack/unpack 转换半精度值后，f16 和 f32 探针均已从 GLSL 经 SPIR-V 转译到 WGSL 并通过 Naga 30 校验。有限值精度、缺少 shader-f16 的宿主回退和新增四组共 972 项定向 CTS 均待客体验证。

本轮离线回归覆盖工作组一致的 32 位 switch 与五次屏障、窄整数跨位宽重解释、工作组指针复制与比较、深度模板别名参数和索引绑定范围。Bresenham 增加动态拓扑、间接绘制、深度钳制与模板处理，着色器校验和命令测试通过，像素结果待复测。

设备作用域串行回放支持按索引选择 R32UI 存储图像进行比较交换，并对有界循环中的 32 位 switch 检查所有跳转。设备测试验证了不同传输、采样和附件用途的兼容颜色图像共享纹理，模拟渲染器恢复快照后仍可加入同一别名组。无原生 f16 的计算路径已通过普通着色器和 FloatControls2 的 WGSL 校验，当前覆盖混合 UBO 和 SSBO、半精度标量和向量、列主序矩阵数组、原子计数器、运行时数组以及顶点捕获。新增嵌套结构数组、非原生列步长、两个半精度分量和一个 32 位字之间的位重解释均通过 WGSL 校验。GPU 数值和 NaN 载荷尚未复验，1.4 候选配置仍要求原生 shader-f16。

顶点捕获与片元回放分别压缩超出宿主槽位上限的数组绑定，离线测试验证两个阶段对绑定 127 的第 17 号元素的访问。线带、三角带和扇形复用已捕获的顶点，按重启标记重新组装图元。新增回归覆盖独立顶点读取跨越多个片元写区间、同一分配中的不相交索引与顶点范围、视图格式和队列族列表换序。新增跨集合 UBO 打包与分阶段刷新测试。4× MSAA 回放区分像素和采样点频率，覆盖早期深度开关及强制逐采样着色。图形循环允许进入循环前确定的动态上限，要求单位步长和严格比较。依赖其他调用的自旋、重叠可写描述符、真实 MSAA 及深度模板结果仍待验证。

1.4 候选为仅传输用途的 R8_UNORM、RGBA8_UNORM 和 R32_UINT 最优平铺别名提供紧密排列的内部布局。模拟命令测试核对了 mip 和数组层偏移、缓冲区和图像的双向字节变化及相邻字节。采样、存储或附件与缓冲区的任意共享组合尚未覆盖。

构建 `a82749ad66b6710fd62b` 通过 75 项设备、31 项 Node 和 3 项 Rust 测试。全量 CTS 已生成 3,215,124 项 mustpass 清单。全量、独立 1.4 快照和软件 f16 定向 CTS 分别在 Chrome 渲染器监听回环端口时返回 EPERM，均未进入客体。P3 未通过验收。

构建 `6a901584a9f18c76ea51` 在串行计算中支持可安全重试的前测、后测原子轮询和 CAS 获取失败。每轮跳过已完成的调用，无进展则报错，直接调度最多 256 个虚拟调用。带外部写入的等待前缀、工作组共享状态与跨阶段自旋仍未覆盖。串行计算、顶点捕获和片元回放按相交区间合并字对齐的缓冲区视图，只回写可写范围。指针比较和求差使用打包后的字节地址，访问边界仍按各自描述符检查。38 项 Node、75 项设备和 3 项 Rust 测试通过。浏览器读回、全量 CTS 和独立快照复验因监听回环端口返回 EPERM 未完成，客体执行 0 项。

无颜色附件的绘制使用 WebGPU 光栅化记录覆盖、插值和朝向，再在计算阶段逐次执行片元。8 项上游顶点和片元内存模型 CTS 已通过，共执行 1,600 次绘制。双实例回归核对 117 个像素各覆盖两次，顶点与片元共享原子时，三角形列表和条带分别得到 246 和 242 张票。快照恢复后时间线到达 3。完整 mustpass 的两次诊断分别停在缓冲视图重提交和命令池重用。设备现于整批回读完成后一起发布映射数据和围栏反馈，30 项相关 CTS 已复测通过。把负载从缓冲改为设备本地图像后，另外 8 项上游 CTS 也通过，记录到 1,600 次绘制和同配置快照恢复。含颜色附件的三角形回归已逐像素核对混合与写掩码。全量验收仍待完成。[测试记录](../../tests/acceptance/venus/p3-progress.json)



另有 16 项使用图像原子标记的定向 CTS 通过，共 3,200 次有序绘制。同次绘制中，四个片元从顶点发布的 R32UI 图像读取到完整 32 位数据，复制到主机的八个 texel 与预期逐字一致。无原子的设备可见性和队列族屏障回归核对了 117 个像素，130 个实例的绘制核对了 1,014 次顶点和片元调用。同配置快照恢复后仍为 1.4.0。正式 master 中，之前失败的四个用例已按原有顺序全部通过。[跨阶段和完整运行记录](../../tests/acceptance/venus/p3-progress.json)

225 项 `api.info.format_properties` 和 156 项图像创建能力查询已全部通过。后者初测有 21 项失败，修复后在 Venus 1.4.0 客体复核了组合 usage 下的 RG8 存储写入、采样和像素回读。两组快照恢复前后的配置散列均一致，时间线为 3。客体还验证了 12 个 workgroup 对 R32 整数图像的原子争用、同一图像的有符号与无符号视图，以及普通顶点和片元着色器的存储图像回读。另有 67 项 texel buffer、25 项 BC、8 项存储图像 blit、7 项 B4G4R4A4 和 20 项计算图像原子 CTS 通过。[格式与快照记录](../../build/venus-p3/p3-core14-r32-formats-reviewed/baseline.json) · [图像创建能力复测](../../build/venus-p3/p3-core14-image-format-properties-reviewed/baseline.json)

跨阶段设备作用域回归新增索引扇形、三角形条带和多颜色附件。条带和扇形均核对了两种 provoking vertex 模式下的顶点、片元调用数及实际 acquire 结果。多附件绘制将同一发布值分别写入 RGBA8 和 R32_UINT，客体核对了第二个附件的全部 4,096 个像素及覆盖区域外的清除值。[客体回读](../../build/venus-p3/p3-core14-mrt-formats-reviewed/venus-vktest.txt) · [条带和扇形结果](../../build/venus-p3/p3-connected-color-provoking/baseline.json)

构建 `e4700b9e62e518facbe1` 在 Metal 上通过 8 项浏览器回归。工作组一致的 switch 贯穿两个带屏障的分支时，3 个工作组分别验证贯穿、直接进入后续分支和默认退出，回读为 `[0,4,65,4660]`。轮询前的一次原子加在重试时没有重复执行。4× MSAA 的蓝色通道解析为 3。顶点捕获与片元回放共用一次绘制计数后，8 项跨阶段内存模型 CTS 记录了 1,600 次有序绘制。客体还核对了 7 个描述符集、带重启的条带与扇形、早晚深度模板测试和遮挡查询。f32、f16 几何运算各通过 90 项，超越函数各通过 396 项，共 972 项 CTS，恢复后的时间线均为 3。[验收记录](../../tests/acceptance/venus/p3-progress.json)

独立 SwiftShader 1.3 客体最初有 18 项 f16 几何用例把无穷值读为 NaN。构建 `249b2ba59ece87fd3891` 在软件半精度路径用整数转换指数和尾数，复测 90 项全部通过。禁用原生半精度的 Metal 和 SwiftShader 浏览器各通过 3,482 个 f16 数值检查。该回归不改变 1.4 候选对原生半精度的要求。

完整清单的首次拷贝诊断记录到 120 项失败。多采样深度和模板拷贝现按物理层与采样点处理，保留区域外的值。仅传输的非别名 RGB9E5 图像使用整数纹理保留共享指数编码，过滤前按原格式解释。D24 写入改用相邻可表示的浮点值，避免倒数乘法舍入多一个单位。深度模板多采样、RGB9E5、D24 和传输队列分别通过 72、48、56、104 项，逐一覆盖 120 个失败 ID。四轮客体快照恢复的时间线均为 3。[定向复测](../../tests/acceptance/venus/p3-progress.json)

构建 `413cdb6d951d4539ba1d` 将整层多采样颜色拷贝映射到各层独立的 WebGPU 纹理，区域拷贝按采样点写入。86 项颜色解析 CTS 全部通过，包括此前两个分片的 6 项失败。定向复测不替代同一构建的完整 mustpass。[颜色解析记录](../../tests/acceptance/venus/p3-progress.json)

构建 `8ca300ead1f396f4c025` 按 framebuffer 层应用加载、清除和解析，普通绘制和查询只执行一次。R32Float 用着色器解析，片元整数输出按附件类型重解释符号，可变 B10G11R11 图像经缓冲区保留位模式供 RG16Float 视图采样。多层清除、片元输出和可变视图分别通过 40、20 和 1 项客体 CTS。另有 20 项缺少可用附件格式，2 项缺少所测采样数，均保留在完整清单中。[定向复测](../../tests/acceptance/venus/p3-progress.json)

对不能直接用作 WebGPU 颜色附件的格式，通过等宽整数附件编码清除值，按 mip 和层回写。130 项图像清除 CTS 在 600 秒限制下完成 105 项，延长到 1,800 秒后从头复测全部通过。浏览器传输测试通过 77 项检查。仅传输用途的最优平铺别名扩展至按单个 texel 存储的原生颜色格式，排除共享指数。模拟测试核对每 texel 1、2、4、8、16 字节的双向写入及相邻字节。44 项 Node 测试和 75 项设备测试通过。采样、存储和附件与缓冲区同时共享仍需验证。[结果记录](../../tests/acceptance/venus/p3-progress.json)

`8ca300ead1f396f4c025` 的完整分片在多层 A2B10G10R10_UINT 附件加载清除时把蓝色 716 截成了 255。构建 `5f72974e06314d9e8c5f` 改用整数片元输出，单层、多层及四采样的 28 项附件清除 CTS 均通过。[复测记录](../../tests/acceptance/venus/p3-progress.json)

构建 `d1b94b2ab9e8035c7b1d` 将整数清除扩展到多采样图像，补测立方体层及局部清除，48 项附件清除与 6 项图像清除均通过。一维纹理采样使用单行二维纹理的行中心，整数读取使用第 0 行。一维、二维可变视图均已复测通过。[清除与视图](../../tests/acceptance/venus/p3-progress.json)

另有 `api.driver_properties.conformance_version` 失败。Mesa 26.1.6 的 `vn_physical_device_sanitize_properties` 把版本固定为 1.4.0.0，固定 CTS 的 Vulkan 版本表从 1.4.3.0 起列出 1.4 系列。保持该失败记录，未修改 CTS 或提前声明通过。[版本字段定义](https://docs.vulkan.org/refpages/latest/refpages/source/VkPhysicalDeviceDriverProperties.html)

构建 `32d46158a7c6f21832cb` 的 1.4 候选将 RG32Float、RGBA32Float 四采样图像拆成每通道一个 R32Float 附件，按分量写入和解析。4 项图像属性查询、16 项附件清除和 12 项图像清除全部通过。浏览器传输测试共 78 项，覆盖按采样掩码更新两个采样点并解析到 65536。多颜色目标、混合和直接采样这些分离附件仍需验证。[结果记录](../../tests/acceptance/venus/p3-progress.json)

设备地址访问链现按行主序和列主序分别计算两个矩阵下标的偏移，并支持通过结构体和 uvec2 读写两字地址。图形、计算绑定状态分开，光栅化丢弃的顶点阶段走捕获路径。前三块分配独立绑定，后续分配在第四个绑定内取得稳定偏移。每次调度或渲染通道结束后按分配范围写回。108 项转换及 12 项多级指针 CTS 通过，包括此前导致第 0 分片异常退出的用例和使用 40 个缓冲区的三级访问。共享绑定仍受 128 MiB 限制，数组描述符别名等组合尚待验证。[设备地址复测](../../tests/acceptance/venus/p3-progress.json)

独立设备地址快照验证了两块分配和恢复前后共 3 次提交。物理地址的无符号原子加在选中的存储字上执行，`op_access_chain.fragment_store` 已通过。旧 ICD 在 4 项布局分配失败测试中返回 QualityWarning。[Mesa 布局分配补丁](../../tools/venus_layout_allocators.patch) 让命令编码使用调用方分配器，内部共享布局仍由设备管理。重新构建后，正常和失败回调共 8 项全部通过。[验收记录](../../tests/acceptance/venus/p3-progress.json)

设备地址管线在绑定确定后编译，别名块按字访问，避免提前编译未使用的非别名变体时拒绝标量布局。36 项标量布局 CTS 复测全部通过，渲染器未再报告对齐错误。[标量布局用例](../../tests/x64/vulkan-cts/p3-address-scalar.txt)

在同一客体中连续运行转换、多级访问、标量布局与片元写入，157 项全部通过。独立验证的结构体复制和连续访问链也已通过。设备地址快照恢复后第三次提交成功，三个 gfxstream 渲染回归通过。[本轮验收记录](../../tests/acceptance/venus/p3-progress.json)

描述符复制测试中，存储缓冲区数组的 6 项复制因按原数组绑定查找各元素的视图而失败。现先拆分缓冲区数组，再按元素绑定合并重叠范围，采样图像仍由原来的索引转换处理。计算和图形复制复测 176 项通过，34 项超过当前描述符数量上限，未出现执行错误。动态偏移另有 14 项通过。[复制用例](../../tests/x64/vulkan-cts/p3-descriptor-copy.txt) · [复测结果](../../tests/acceptance/venus/p3-progress.json)

在关闭光栅化的单顶点阶段管线中保留图像写入。捕获阶段按需合并缓冲区，为索引缓冲区保留绑定，避免创建超过宿主上限的管线。63 项描述符更新和 50 项四组常量索引测试通过，包括此前失败的 10 项顶点用例。[四组描述符测试](../../tests/x64/vulkan-cts/p3-descriptor-random.txt)

同一着色器混用纹素缓冲区和动态索引图像时，先处理两类索引，再按元素拆分绑定。310 项复测中 230 项通过，含原先失败的 104 项。80 项涉及未启用的输入附件动态索引，均返回相应的 NotSupported。全量检查新增 294 个必须通过的清单 ID，覆盖地址、布局分配、动态偏移、描述符更新和常量索引。[索引用例](../../tests/x64/vulkan-cts/p3-descriptor-indexed.txt) · [验收记录](../../tests/acceptance/venus/p3-progress.json)

全量测试在一次复制跨越四个不可变采样器绑定时发现两项颜色错误。写入和复制现在分别跟踪各端的数组位置，跳过空绑定，保留目标布局的采样器。单图像和四图像的两种绑定顺序均已通过。原 210 项复制回归复测 176 项通过、34 项超过上限。[跨绑定用例](../../tests/x64/vulkan-cts/p3-immutable-sampler.txt)

绑定号 32766 和 65534 现在由布局分配内部空槽，着色器和实际资源使用同一映射。直接绑定 276 项以及动态偏移、推送、模板更新 376 项通过。布局中超过 150 个非空绑定时的编号范围仍有限。立方体存储图像使用二维面数组，数组大小按立方体数量查询。图形阶段根据实际写入确定存储图像访问权限。80 项图像形状测试复测通过，其中原有 52 项失败。[验收记录](../../tests/acceptance/venus/p3-progress.json)

随机内联统一块测试中，类型声明的位宽 32 覆盖了编号 32 的整型索引。顶点捕获失败导致后续围栏返回 VK_ERROR_UNKNOWN。指针转换现排除类型声明，48 项复测全部通过。[内联统一块混合测试](../../tests/x64/vulkan-cts/p3-inline-random.txt)

纹素缓冲区占满存储绑定时，统一缓冲区可能无法容纳步长为 4 字节的推送常量数组。此时重新分配存储绑定，并保留原始步长。定向复测 120 项全部通过。[纹素缓冲区用例](../../tests/x64/vulkan-cts/p3-texel-pressure.txt)

单物理设备的 DeviceIndex 为零。VX.DISPATCH 在原三维数量后接受可选的三维起点，保留原有命令的零起点语义。工作组坐标加起点，全局坐标加起点与本地大小的逐分量乘积。设备索引与两种管线标志下的 dispatch base 共 3 项复测通过。[设备组测试](../../tests/x64/vulkan-cts/p3-device-group.txt)

按结构体成员的位置与插值修饰展开图形接口，深度偏移常量转换前限制在有符号 32 位范围，完全离屏的视口使用空裁剪区。接口与偏移 10 项、视口 72 项通过。三角扇间接绘制按提交顺序读取命令并复用直接绘制，48 项复测通过。间接路径要求渲染通道可拆分，活动精确查询和变换反馈尚未覆盖。[绘制回归](../../tests/acceptance/venus/p3-progress.json)

视口与附件部分重叠时保留原始坐标变换，只把裁剪区限制在附件内。跨阶段描述符绑定 3 项和视口 72 项复测通过。单采样的 SamplePosition 取像素中心，四倍采样与 FragCoord 共用标准采样位置。隐式逐采样着色 39 项通过。按屏幕坐标导数还原线性插值的采样值与偏移值，单采样和四倍采样 24 项通过。该路径只覆盖直接读取的中心采样 noperspective 输入。[插值用例](../../tests/x64/vulkan-cts/p3-linear-interpolation.txt)

计算着色器保留存储屏障和原子操作，去除 Chrome 暂不接受的 WGSL `@coherent` 标记。仅对无提前退出且含单个屏障的条件分支保存每个调用的选择，在分支外执行屏障。对小于 WebGPU 最低绑定大小的存储缓冲区按原始范围计算数组长度。补齐半精度 NaN 和无穷判断以及向量 NClamp，12 项复测通过。[计算回归](../../tests/x64/vulkan-cts/p3-compute-basic.txt)

点坐标反射的临时位置 95 与双通道浮点拆分标记分开编码。组合回归 118 项、动态视口和裁剪 2 项、实例化索引间接三角扇 2 项通过，后者的两个动态顶点输入变体按可选扩展缺失返回 NotSupported。候选要求宿主支持 rg11b10ufloat-renderable，允许 B10G11R11 浮点附件和混合。单浮点附件同时使用常量颜色和常量 Alpha 时，静态源因子乘入四通道片元输出，不改变其 Alpha。动态混合常量及多个附件同时需要不同常量的情况尚未覆盖。输出位置 30 项、清除 36 项和混合 100 项通过。[混合与清除清单](../../tests/x64/vulkan-cts/p3-packed-float-attachments.txt)

同一位置的 Component 输入和输出在数组展开后合并成向量，顶点输入、阶段间接口与片元输出 68 项通过。以 16 位拆分 32 位乘积，按位计算加法进位与减法借位。标量、二至四分量向量共 72 项通过，另有 24 项要求可选的几何着色器，按原因核对 NotSupported。[整数计算](../../tests/x64/vulkan-cts/p3-extended-integer.txt)

全量诊断分片 1 在 `add_signed_compute_reference` 中止。物理寻址现支持有符号整数原子操作、比较交换和单一符号类型的极值运算。含原子成员的工作组结构体按字段读取。顶点原子写入使用捕获路径，片元在不涉及导数等跨调用操作的条件下由 WebGPU 抑制辅助调用的副作用。计算 48 项、图形 64 项通过。单个物理存储区混用有符号和无符号原子极值仍未支持。[原子操作验收](../../tests/acceptance/venus/p3-progress.json)

提前片元测试的 12 项 CTS 通过。单采样三角形列表按图元记录真实深度或模板测试的可见性，再执行原子写入。末尾无条件丢弃片元时保留已完成的深度模板更新和存储写入，跳过颜色输出。

有符号位域提取对零宽度返回零，24 项计算、顶点和片元 CTS 通过。为避免大分母的倒数下溢，atan2 对两个输入按相同的二次幂缩放。8 项精度 CTS 通过，另 2 项五分量用例因未公布 longVector 返回 NotSupported。

16 位和 32 位存储路径通过 16 项半精度标量数学和 16 项结构返回值精度 CTS。半精度 frexp 和 modf 先精确扩展到单精度，再按 SPIR-V 的成员类型构造结果，保留 32 位指数。Chrome 已执行半精度打包位转换，独立 Naga 命令行仍无法解析解包辅助函数的向量分量访问。

半精度数组保留 16 字节步长，浮点转整数按整数上界截断，半精度无穷值先扩展到单精度。37 项转换 CTS 通过。另有 3 项要求单轴调度 66,288 个工作组，超过设备上限 65,535，均返回 NotSupported。

在 32 位存储上验证半精度运算，16 项四分量向量精度和 18 项矩阵逐分量乘法、外积 CTS 均通过。

混合循环退出的顶点用例曾触发 Metal 设备丢失，随后围栏等待失败。对循环内含提前返回的顶点循环，将提前 continue 改为分支汇合，保留每轮自增。三个阶段的原始用例和 288 项矩阵索引 CTS 通过。顶点非原子存储使用计算捕获，SampleID 触发逐采样坐标计算。另有 48 项函数、除零与坐标用例通过，3 项需要几何或细分着色器的用例返回 NotSupported。

一维阴影采样在单行二维纹理上保留独立深度参考值和可选数组层。计算、顶点、片元阶段共 24 项索引 CTS 通过。

在绘制时按绑定视图、采样器和片元导数计算纹理 LOD，覆盖数组、立方体、非零基准层、零导数和采样器上下限，190 项 CTS 通过。

多重采样纹理尺寸查询从绑定视图取得尺寸与层数，16 项 CTS 通过。

整数立方体数组按六层一组选择面。最近邻深度比较按显式梯度、偏移或 LOD 选择层级。57 项 CTS 通过，8 项计算阶段隐式导数因缺少 VK_KHR_compute_shader_derivatives 返回 NotSupported。

镜像钳制在所选 mip 级别施加纹素偏移后折叠坐标。最近邻和线性过滤的 71 项显式梯度用例通过。

边缘钳制与镜像钳制的 138 项显式 LOD 偏移用例通过。

136 项顶点、片元隐式 LOD 纹素偏移用例通过，包括着色器指定偏置的路径。

投影采样在扩展一维坐标前对空间分量和深度参考值执行投影除法，154 项顶点与片元测试通过。

投影纹理偏移在镜像钳制下通过 198 项 CTS，22 项计算阶段隐式导数因缺少 VK_KHR_compute_shader_derivatives 返回 NotSupported。

结构体逻辑复制通过 2 项 CTS。顶点捕获仅绑定入口读取的顶点缓冲区，为只写存储且无输出的顶点着色器提供 WGSL 所需的位置返回值，复测没有管线错误。

并发拷贝通过 120 项，线性 RG32F 的 36 项和需要 maintenance9 的 60 项返回 NotSupported。Mesa 逐区域收集有效行，避免将整批区域的行间填充写入命令流。

设备作用域图像访问通过 177 项。另有 195 项需要线性存储图像，18 项需要当前不支持的颜色附件格式。获取与发布屏障在图像访问序列两端由命令边界保证，内部屏障保留重放处理。

主机图像拷贝复测通过 35 项，覆盖 3D 体积与 2D 数组偏移。另两项同时请求 3D 图像和非零数组层偏移，超过 3D 图像的一层限制，按原始用例保留 NotSupported。

扩展用途查询在两种属性入口下通过 138 项，182 项因基础格式或兼容视图用途不支持返回 NotSupported。对可变颜色图像按兼容格式类合并用途，保留深度模板、压缩和线性图像限制。

扩展用途视图读写复测通过 75 项，141 项因格式特性、用途或整组格式均具备所测特性而返回 NotSupported。首次全范围视图在尚未写入的图像上选择兼容底层格式，16 位归一化纹理通过浮点拷贝供采样。

跨格式存储读写 113 项全部通过。按视图格式与 mip 层为兼容纹素建立临时存储视图，按字节回写所选图层。

可变视图复测通过 55 项，122 项受格式、多重采样数或扩展标志限制。整数解析以每个 32 位分量一张 RGBA8Uint 多采样附件保留位模式，使用样本 0。浮点 MSAA 原有 32 项复测通过。

三个分片在不同的精度用例中中止。独立客体复测 length、tanh 与 sqrt 的 4 项全部通过，快照恢复后时间线为 3。中断的分片不计入完整验收。

显式 LOD 偏移在重复、镜像重复和边框钳制下通过 207 项。按整数右移计算 mip 尺寸，线性过滤逐轴计算边框覆盖率，最近采样在深度比较前应用边框值。

线性 RGBA8_UINT 的 240 项专用图像分配与映射用例全部通过。1.4 配置仅为这种线性格式增加传输用途。

501 字节存储绑定的主机并发读取、专用图像分配与四种缓冲区大小的传输到图形屏障通过 6 项。渲染通道按缓冲区读写冲突拆分。

GLSL450 和 Vulkan 内存模型中三阶段的缓冲区与图像同步、队列族物理缓冲区消息传递通过 10 项。额外检查渲染器无管线和绘制错误。

SPIR-V 1.4 图像扩展操作数通过 75 项，6 项 R64 因未启用 shaderInt64 返回 NotSupported。图像边界按格式符号位重解释 32 位通道。

缓冲区、物理地址和图像的消息传递与读后写测试通过 132 项。44 项计算用例在两个队列上执行了 17,600 次有序调度，图形测试覆盖顶点和片段阶段。

图像限定符通过 56 项，覆盖 coherent、volatile、restrict、纹素缓冲区和各维度图像。存储图像与纹素缓冲区保留显式读写和工作组屏障。

旧分片中另有 117 项重复与边缘钳制寻址下的纹理偏移、投影偏移和显式 LOD 投影偏移用例，定向复测全部通过。

图形管线屏障的 all 和 all_device 组合通过 16 项，覆盖两种顶点步长和四种缓冲区大小。多用途缓冲区的 R16_UINT 视图可供统一纹素读取，显式存储用途仍被拒绝。3,593 批 VX 命令无绘制错误。

先读后写的设备与队列族作用域测试通过 78 项，覆盖计算、顶点和片元阶段。26 项计算用例在两类队列各运行 200 次，共核对 10,400 次有序调度。

共享内存布局 70 项、填充字节保护 1 项和置换索引 3 项全部通过。GLSL450 的释放与获取原子操作无独立屏障时也按顺序执行。每个置换索引网格的 65,536 次调用分两批处理，保留原始网格大小和全局编号。

图形和计算管线的二维 RGBA8 视图通过 120 项，覆盖 UNORM、SNORM、UINT 和 SINT 的分量重排及子资源范围。

非归一化坐标随采样器传入 VX。浮点采样按视图范围归一化，整数采样直接取纹素坐标。精确采样 108 项通过，36 项 R32 纯色用例因不支持线性过滤返回 NotSupported。

投影偏移的边框钳制测试通过 198 项，包括旧分片的 36 个失败用例。另 22 项计算着色器隐式导数因缺少 VK_KHR_compute_shader_derivatives 返回 NotSupported。

1.4 客体采用 256 MiB 主机可见窗口，Vulkan 可见堆为 240 MiB。默认 Venus 仍为 128 MiB 窗口，恢复时拒绝不兼容的窗口大小。协议区分原始图像字节数和普通数组元素数。Mesa 在非原始布局拷贝中按块行拆分大图，保留行距和切片间距。双向传输通过 24 项，包含 4096×4096 的 R32_SFLOAT 和 RGBA8_UNORM，另 6 项 D32 因不支持主机传输返回 NotSupported。原有格式复测 35 项通过，2 项按预期返回 NotSupported。

顶点捕获补齐 A2B10G10R10_UNORM、BGRA8 和 A8B8G8R8 打包属性解码。越界访问通过 82 项，包含原先失败的 6 项 10 位属性。其余 67 项逐项核对了 robustness2、间接绘制计数、多绘制或 64 位图像原子扩展缺失的原因。

单调用子组中的共享内存原子操作保留在原生计算管线，工作组作用域的有序原子操作不能走该路径。消息传递与先读后写通过 12 项，另 2 项在两类队列上均因无法分配非本地图像内存返回 NotSupported。

工作组作用域的共享原子交换保留在原生计算管线。仅在入口基本块内插入发布前和获取后的屏障，分支内操作不使用该路径。复测 12 项通过，2 项因非本地图像分配不支持返回 NotSupported。

共享数据配合普通缓冲区、物理地址和图像原子标志，子组及工作组两种作用域通过 20 项，4 项因非本地图像分配不支持返回 NotSupported。

共享原子标志搭配独立内存屏障或原子操作自带的释放与获取语义，在子组、工作组、coherent 和 noncoherent 组合中通过 96 项。

控制屏障按执行作用域保留工作组同步，独立内存屏障与控制屏障合并语义均覆盖。普通缓冲区、物理地址、图像及共享数据的 88 项复测全部通过。

设备与队列族作用域的原子交换保留存储原子操作的可见范围，工作组统一执行共享内存屏障。缓冲区、图像与物理地址三条路径的消息传递与读后写共 12 项 CTS 通过。

物理地址映射保留原子读与写指令。共享数据由普通缓冲区、图像或物理地址中的原子标记保护时，四种作用域下的 24 项 CTS 通过。

共享内存中的原子标记仅由本工作组访问，屏障保留所保护的缓冲区或图像存储类别。设备与队列族作用域的 24 项原子交换、读和写 CTS 通过。

工作组标记与设备或队列族作用域的显式屏障组合，覆盖单侧与双侧屏障，36 项 CTS 通过。

外部原子标记与设备或队列族内存屏障组合采用完整工作组回放，保留组内原生并行。36 项 CTS 通过，两个支持计算的队列共核对 14,400 次回放调度。

设备与队列族作用域的 520 项消息传递及读后写组合中，440 项通过，80 项由两条队列确认不支持非本地内存图像。核对 48,000 次回放调度与虚拟机快照恢复。

单线程子组的原子发布不再依赖预先存在的控制屏障。普通缓冲区、物理地址和图像组合的 180 项 CTS 通过，没有串行调度。

工作组作用域从原子操作取得屏障作用域。无需前置控制屏障的 180 项跨存储类别组合通过，保持组内并行。

计算着色器根据实际写入与原子操作区分只读缓冲区，动态偏移后重叠的只读输入可共用存储。两种绑定命令、逆序提交等 64 项数组 CTS 通过。

整数立方体及数组的隐式 LOD 先求方向向量导数，再向当前面投影，避免跨面差分导致 mip 选择错误。13×13 组合采样器网格的 35 项 CTS 通过。

重排通道后的整数立方体从副本的第零层与第零级读取，片元与计算阶段的 48 项视图通道组合通过。

图像与采样器分别绑定时，整数立方体及数组的 28 项奇数尺寸网格测试通过。

边界色先补齐格式缺失的分量再应用视图映射，二维 gather 的四个采样点独立判断是否越界。片元及计算阶段的 240 项边界色和通道重排 CTS 通过。

客体缓存按完整编码复用首个独立管线，渲染端按模块和布局生命周期保存显式管线缓存。低并发下 18 项管线创建控制 CTS 全部通过，高并发下曾出现首次批量返回 720 微秒的耗时警告。全量验收继续要求无警告。

分层及分通道的 4× MSAA 采样按层和样本索引重组，保持原始图像尺寸查询。12 项 CTS 通过，4 项 R32_UINT 由既有单采样能力和 CTS 原因核对。

设备地址存储区的读写权限检查覆盖未调用的辅助函数。18 项设备地址与 64 项动态偏移数组同时通过。

RGB565 边界颜色先补齐 Alpha 为 1，再应用分量映射。片元和计算采样 80 项通过。

单独采样深度与模板时，按红色通道补齐边界颜色，模板分量映射使用无符号整数视图。370 项通过，180 项组合格式显式映射 A 或 ONE 因未声明 depthStencilSwizzleOneSupport 返回 NotSupported。

整数采样按绑定的采样器应用 LOD 偏移与上下限，再选择最近 mip。镜像钳位以边缘为轴反射一次。1D 片元和计算共 28 项通过。

206 项动态渲染与传统渲染通道回归通过。覆盖二维数组视图的输入附件、同一子通道的逐样本读取、RG32 浮点多重采样分量重组，以及忽略清除值中格式缺失的分量。

159 项视图采样复测通过。整数立方体与立方体数组按采样器限制 mip 范围，正数最小 LOD 选择缩小过滤。

无窗口交换链可变格式视图通过临时渲染附件保存和回写原始字节。RGBA、BGRA 与 sRGB 格式交叉绘制、拷贝和采样共 15 项通过。

32 位无序浮点比较显式检查两个输入的 NaN 位型。去除不影响执行的行号指令后共 9 项通过，另 3 项因几何与细分阶段未启用而返回 NotSupported。

整数点积计算路径按操作码对 8/16 位分量作符号或零扩展，饱和累加按结果宽度限制。97 项无符号点积回归通过。

物理存储缓冲区访问链保留矩阵布局和分量步长。原先在 column_major_mat2 中断的问题已在定向复测中消失，布尔向量和行列主序矩阵共 84 项通过。

78 项渲染附件用例通过。局部清除保留渲染区外像素，输出变量初始值在入口执行，深度写入应用静态逐样本覆盖掩码，模板解析取样本零。

32 位整数附件按通道分离采样平面后，单层与数组多重采样 16 项全部通过。此前 4 项 R32_UINT 的可选跳过已改为要求通过。

`core14-scalar-ssbo` 在候选客体通过 119 项随机 SSBO 布局及快照恢复，覆盖窄整数、矩阵步幅、无定长尾数组和共享内存的描述符。

`core14-occlusion-clear` 的 16 项保守遮挡查询全部通过。清除时暂停原生查询，合并前后两段计数，覆盖颜色和深度清除、两种等待方式及两种结果宽度。

`core14-diff-attachments` 在客体通过 12 个不同尺寸颜色附件用例。对帧缓冲范围逐样本暂存与回写，保留渲染区域以外的内容。

`core14-robust-ranges` 的 106 项缓冲区及图像健壮性测试全部通过，覆盖短描述符、矩阵列和标量访问、顶点捕获、多重采样及 RG32 存储图像。

`core14-sample-coverage` 的 4 项多重采样测试通过，覆盖点展开、最小样本着色比例及当前样本上的透视插值。

`core14-spirv-objects` 在客体通过 61 项 SPIR-V 汇编用例，覆盖图像和采样器共享绑定、存储图像格式、指针别名、提前深度测试、未使用入口和跨步幅复合值复制。

`core14-nested-ssbo` 通过 35 项嵌套及随机存储块布局，包含曾令客体退出的物理地址两层矩阵数组。

`core14-spirv-narrow` 在候选配置通过 97 项窄类型与指针初始化用例，覆盖半精度向零舍入、向量重排、有符号比较和算术移位。

`core14-dot-products` 在同一客体运行通过固定清单全部 1,392 项计算着色器整数点积，覆盖符号组合、打包、饱和累加和普通点积。

`core14-pass-grid` 按固定顺序通过 1,198 项渲染通道、动态渲染、输入附件和多重采样解析测试。清除管线按颜色写入掩码区分共享宿主格式的 RGB565 与 RGBA8，避免跨用例丢失 Alpha 写入。

描述符与采样回归 800 项通过，覆盖整数立方体贴图的 LOD 偏移、经函数参数传递的深度比较采样器、按视图格式读取存储图像和短绑定范围下的整矩阵复制。快照恢复后时间线推进到 3。

743 项渲染通道、多重采样及访问健壮性回归通过。多路 RGBA32F 多重采样颜色输出按目标拆分无副作用的绘制，保留片元采样掩码。顶点阶段的可变指针写入不再因片元阶段仅声明同一能力而被拒绝。

SPIR-V 与缓冲区布局定向回归 261 项通过。按指令处理算术右移和带符号位提取，修复空结构、未定义值、图像形参、半精度向量标量布局和物理地址嵌套结构的范围映射。

32 位分量四重采样清除与解析回归中，R、RG 和 RGBA 共 54 项通过，RGB 的 18 项逐项核对了无传输支持的原因。整数格式解析时从各通道平面重建首个样本。

主机写入后由计算着色器读取存储图像的四项屏障测试单独运行均通过。

Vulkan 前端分配时保留堆记账，VX 在首次访问时创建 GPU 缓冲区。连续执行 202 项内存分配和 4 项屏障测试，200 项通过，6 项由 CTS 判定按分配粒度取整后超过堆容量。快照恢复后时间线推进到 3。

第 3 分片渲染器连接中断时所在的 56 项顶点与片元整数取模赋值用例已单独复测通过。连接中断仍按全量失败处理。

对照历次诊断日志补充的 727 项回归全部通过，覆盖图像操作、描述符绑定、绘制和半精度内建函数精度。

渲染通道内的 32 位分量多重采样清除回归 72 项通过。矩形清除写入与图像创建一致的物理平面，每个整数通道完整写入四个字节。

多视图点大小回归 16 项通过。动态渲染和 RenderPass2 均使用已按视图索引特化的顶点着色器捕获点大小，覆盖稀疏掩码和最大视图数。

管线缓存数据回归 261 项通过，另 1 项核对了未启用的 maintenance8 扩展要求。Mesa Venus 对仅含头部的完整缓存返回成功，短于头部时仍返回 VK_INCOMPLETE 且不写入。

多种颜色格式与深度模板同时使用的 40 项四重采样回归通过，覆盖局部清除、输入附件及首样本深度模板解析。保留其他颜色输出和内建输出，仅将宽整数目标拆分为各分量平面。

四重采样插值 40 项与管线缓存健壮性 7 项通过。按输入变量处理质心与当前样本限定，透视偏移插值分别计算分子与齐次坐标倒数，短 uniform 范围使用补零的临时缓冲。

整数立方体贴图和立方体数组 LOD 偏移回归 160 项通过，覆盖片元与计算着色器以及有符号和无符号格式。

常量颜色与常量 Alpha 参与的定点颜色混合已按先钳位再应用源因子的顺序处理。RGB10A2、RGBA8 和 sRGB 三组共 300 项通过。

1.4 配置上线性传输图像支持二维立方体兼容标志。R8 与 RGBA8 的线性和最优平铺主机拷贝 16 项通过，覆盖剩余数组层。

四重采样解析和输入附件回归 270 项通过，含目标非零 mip 层级、基准数组层和多颜色附件。另 18 项核对了动态渲染多重采样局部读取未启用的原因。

深度模板和有符号整数多重采样回归 49 项通过，另 17 项逐项核对了动态渲染多重采样局部读取条件。

顶点存储写入和越界复制 18 项通过，覆盖显式与隐式位置声明、多视图、整矩阵与向量成员。

`core14-spirv-access` 在客体通过 114 项 SPIR-V 回归，覆盖对齐访问、工作组指针比较、不可达合并块及半精度量化。

`core14-physical-arrays` 在客体通过 117 项 std430 双层物理地址数组测试，覆盖 8 位、16 位整数与半精度浮点数的向量和标量读写。

`core14-stencil-absent` 覆盖未绑定模板附件时的静态和动态模板测试。16 项通过，另两项核对了 D16_UNORM_S8_UINT 不支持的格式原因。

`core14-rg32-inputs` 的 324 项 RG32 多重采样输入附件回归全部通过，覆盖两代渲染通道接口、独立分配和子分配。

`core14-strip-volume` 通过 13 项测试，覆盖启用及禁用图元重启的条带和扇形绘制，以及向 3D 图像切片的多重采样解析。

`core14-device-views` 在单设备组通过 22 项回归，覆盖设备索引作为视图索引的顶点写入和 32 位分量格式的兼容渲染通道解析。

`core14-special-floats` 在客体通过 150 项，覆盖 frexp 和 modf 的两种返回方式、负零与无穷大、折射、行列式和成员调试名称。

`core14-mixed-bitcount` 验证物理地址上的位计数。32 位输入的 12 项通过，非 32 位输入的 24 项均核对了 maintenance9 扩展要求。

`core14-physical-random` 已完成 1,725 项随机物理地址 SSBO 布局及快照恢复。其中 1,718 项通过，7 项按测试源码核对了每阶段存储缓冲区数量上限。

`core14-signed-branches` 通过 201 项，覆盖指令决定符号的算术及原子极值、相同跳转目标、不可达写入、调试名称和图形阶段半精度拆分结果。

`core14-physical-fields` 通过 436 项物理地址位域插入、有符号与无符号提取和位反转，包含 8、16、32 位偏移和宽度操作数。

`core14-special-stages` 通过 410 项顶点、片元和半精度计算浮点控制回归，包括 frexp 对负零的符号保持。

`core14-query-discard` 在渲染通道外开始和结束遮挡查询，跨通道累加 64 位结果。6 项普通查询通过，另外 26 项因未公布动态透明度覆盖、精确查询或早期采样掩码顺序能力而跳过。快照恢复通过。

`core14-wide-inputs` 中 R32 与 RGBA32 有符号和无符号多重采样输入附件通过两代渲染通道的 432 项，144 项动态渲染用例因未启用多重采样本地读取跳过。快照恢复通过。

`core14-frag-depth` 的 20 项片元深度测试和快照恢复通过。保守深度提示保留片元深度写入，只有强制早期测试才忽略该写入。

`core14-physical-unsized` 通过物理存储缓冲区的 36 项两层运行时结构数组测试与快照恢复，包含分片 6 中断时的标量布局实例数组。

`core14-nested-insert` 的 78 项计算、片元和顶点测试及快照恢复通过。深层 `OpCompositeInsert` 使用函数临时变量，避免对矩阵数组反复展开导致转译器溢出。

`core14-physical-multi` 的多层嵌套物理缓冲区结构通过 48 项与快照恢复，覆盖每块独立缓冲区和共享缓冲区的标量布局实例数组。

`core14-empty-fs` 依据最终片元输出位置禁用未写入附件的颜色写掩码。5 项通过，3 项因曲面细分与剔除距离能力未启用跳过。混合附件 40 项及两组快照恢复均复测通过。

`core14-mask-pattern` 复测两个尺寸的 10 项四倍采样与快照恢复全部通过。`SampleMaskIn` 与管线固定掩码相交，保留像素频率和采样频率两类着色器的调用方式。

`core14-sparse-planes` 对齐宽整数附件前的空槽位，传统渲染通道及动态渲染的 10 项多通道用例与快照恢复通过。

`core14-indexed-interpolation` 通过非一致数组索引的质心、采样点和偏移插值 3 项及快照恢复。偏移插值在按像素选择数组元素前对每个固定元素求导。

`core14-depth-view` 的单视图深度预绘制与后绘制在视图掩码为零时将 `ViewIndex` 特化为零，12 项及快照恢复通过。

`core14-storage-views` 在通道打包前按逻辑视图格式特化存储图像读写。24 项及快照恢复通过，检查了 WebGPU 绑定验证错误。

`core14-line-continuity` 的线带绘制与工作组共享标志控制的图像遍历通过，快照恢复通过。多边形线模式因未启用 `fillModeNonSolid` 跳过。

`core14-single-coverage` 通过 8 项单采样透明度覆盖和采样掩码测试，验证片元缓冲区写入前后设置覆盖的行为以及快照恢复。

`core14-color-write` 验证动态拓扑和光栅化丢弃状态下的顶点缓冲区写入，核心用例和快照恢复通过，另外 2 项因未启用 `VK_EXT_color_write_enable` 跳过。

`core14-compute-branches` 的真假分支指向同一标签时，计算阶段 2 项及快照恢复通过。

`core14-pointer-stores` 中计算阶段 17 项可变指针读写与快照恢复通过，另 1 项要求未启用的可变描述符类型。函数与私有指针槽接受显式零内存访问掩码。

`core14-vertex-discard` 验证无片元阶段且动态光栅化丢弃关闭时的顶点缓冲区写入与快照恢复，结果通过。

`core14-source-null` 的 16 项和快照恢复通过。转译前移除源码调试记录，计算阶段识别从变量加载的存储缓冲区指针。

`core14-phi-order` 中循环与分支合流测试通过 20 项及快照恢复，另 1 项依赖长向量。跨基本块使用的函数局部访问链在使用点重新生成，避免把指针存入 WGSL 局部变量。

`core14-shift-right` 在计算、顶点与片元阶段完成有符号和无符号向量的逻辑右移与算术右移 108 项及快照恢复，全部通过。

`core14-vertex-sync` 中两代同步接口的顶点图像写入与间接计算读取通过 84 项和快照恢复，7 项依赖 maintenance9。顶点着色器写入存储图像时先执行计算捕获。

`core14-clustered-half` 在运行时从整数位模式生成非有限半精度值，计算和图形子组的 16 项聚簇极值及快照恢复通过。

顶点图像写入与跨队列、传输同步 `core14-sync-transfers` 163 项全部通过。

`core14-sync-order` 9 项时间线信号顺序及主机传输测试全部通过。

`core14-border-filter` 图形和计算两条路径的线性与混合边框过滤 8 项全部通过。

`core14-depth-secondary` 深度偏移及次级命令缓冲深度覆盖 23 项全部通过。D24 路径在片元阶段按 UNORM 单位计算偏移和斜率，避免浮点后端的偏移随 Z 指数变化。

`core14-spirv-ids` 通过 6 项计算、顶点及片元测试，其余 6 项依赖几何或曲面细分阶段。长算术链在写出 WGSL 时分段保留中间值，避免递归展开耗尽栈。

`core14-border-mips` 216 项二维边框组合全部通过。分别计算两个 mip 层的半纹素覆盖，并在放大和缩小过滤器不同时保留原始 LOD 的过滤选择。

`core14-border-array` 二维数组纹理的 216 项边框过滤组合全部通过。

`core14-border-volume` 三维图像 72 项通过，覆盖单轴与三轴边框、镜像及线性 mip 过滤。

`core14-volume-transfer-filter` 从完整诊断中补充的三维边框过滤 24 项通过。

`core14-address-fragment` 通过 17 项片元地址访问测试。在别名规划时保留原始客体描述符集编号，避免重复映射私有地址集。

`core14-address-fragment-grid` 288 项全部通过，覆盖描述符集 0 和 3 的片元指针加载、双字转换、单分配与多分配及非零偏移。

`core14-unused-coverage` 在首个颜色附件未绑定时通过着色器计算 Alpha 覆盖，透明和不透明两项均通过。

`core14-unused-functions` 8 项通过。图形着色器只编译当前阶段选中的入口，避免未启用的顶点入口引入存储写限制。

`core14-nested-unsized` 三层运行时数组的标量布局 117 项通过。对 12 字节步幅矩阵按客体字节偏移访问，保留行主序、列主序及分量写入语义。

`core14-sampler-aniso` 8 项通过。启用各向异性时使用 WebGPU 要求的线性过滤组合，非归一化坐标按图像尺寸计算边框覆盖。

`core14-feedback-fuzz` 18 项变换反馈通过，按块成员偏移写入，块数组实例使用连续反馈缓冲区。没有位置输出时保留计算捕获结果。

`core14-plane-ints` 24 项平面别名测试通过。兼容整数视图按位解释同一存储，R16_UNORM 先重解释再转换为可采样的浮点纹理。

`core14-feedback-vertex` 顶点变换反馈 1,084 项中 386 项通过，394 项需要 shaderFloat64，47 项超出单缓冲区数据上限，257 项超出顶点输出分量上限。

`core14-block-components` 通过 14 项接口块分量匹配及 3 项 8 位索引列表绘制。

`core14-anisotropic-grid` 128 项通过，线性各向异性采样在最近 mip 仅能选择第 0 层时限制到该层。

`core14-image-write-width` 100 项通过。标量、短向量写入按真实通道扩展为 WGSL 所需的四分量，未启用可变指针能力时兼容仅声明扩展的模块。

`core14-attachment-order` 多次绘制间屏障的 6 项附件读取通过，含四重采样深度读取。模板及整数四重采样两项由 CTS 的整数采样数检查判定不支持。

`core14-resolve-volume` 命令和渲染通道解析到三维切片的 8 项通过，另 2 项需要宽度为 4096 的三维图像。

多入口模块按 Vulkan 原名和阶段选取入口，创建 WebGPU 管线时使用 Naga 实际生成的名称。两项计算入口 CTS 通过。

接口块成员从块级起始位置展开并保留各自的插值方式，顶点捕获按实际读写收窄存储图像的访问权限。接口块 3 项、顶点与片元存储图像读取 2 项通过，另 3 项因未提供几何或细分阶段返回 NotSupported。

随机 16 位标量 SSBO 布局 100 项通过。描述符数组仅为实际使用的元素生成块指针，避免未引用的无定长块留下无效的 Uniform 指针。

在选择存储布局和窄整数扩宽之前统一展开单通道子组操作。8 位与 16 位有符号、无符号整数的计算子组广播 96 项通过，覆盖显式要求子组大小为 1 的管线。

非归一化坐标过滤 120 项中 63 项通过，57 项按三次过滤、格式与模板计算渲染的具体限制核对。线性边框混合按视图扩展缺失分量后再应用通道映射，覆盖 RGB 格式隐含的 Alpha 值。

分开重放多重采样颜色附件后保留逻辑命令流的绑定与动态状态。4 个颜色附件在单采样和 4 倍采样下均通过，8 个附件的两项按反馈附件数上限核对。

1.4 候选配置为现有内存绑定命令公布 VK_KHR_bind_memory2 别名。无窗口交换链图像的独占和并发共享两项通过。

16 位 UBO 的随机乱序偏移、嵌套实例数组、2 字节标量与 6 字节向量共 9 项通过。按字对齐 WebGPU 的缓冲区拷贝，不能作为宿主共享数据的逻辑类型按原始字节布局访问。

存储图像的 SPIR-V 深度标志分别为深度和未知时，按实际 RGBA8_SNORM 视图执行读取，顶点和片元阶段共 4 项通过。

将 8 位和 16 位扩展乘法拆成 32 位乘积的高低部分，计算着色器通过有符号位段提取扩展负特化常量，乘法、转换与算术右移 7 项通过。

8 位与 16 位计算子组算术 672 项通过，覆盖有符号与无符号标量和向量的归约、包含式及排除式扫描。

变换反馈按位置与分量共同定位输出，覆盖含空隙的布局和 64 个输出分量，75 项通过。

19 项 UBO 实例数组和单块布局通过，覆盖无引用的紧密矩阵数组块及窄标量和半精度向量。

变换反馈按完整图元计算写入容量，非索引线带、三角带与三角扇按实例展开顶点，保持绕序。恢复计数器、点大小与图元顺序共 109 项通过。

按阶段属性识别 WGSL 入口，排除 Naga 在末尾追加的矩阵求逆辅助函数。矩阵求逆精度 4 项通过。

`core14-fuzz-control` 的 35 项 GraphicsFuzz 测试全部通过。覆盖循环中的片元终止、跨 switch 的循环退出、贯穿分支、跨块局部指针复制、不可达的越界访问和运行时算术。

`core14-mutable-draw` 通过 78 项。扩展用途图像在第一次完整视图绑定时按视图格式分配多采样通道，按原始位重解释 R32 有符号和无符号采样视图。覆盖 70 项解析与 8 项采样。

`core14-mutable-views` 更新后通过 74 项，另有 88 项受采样数限制、15 项缺少 VK_KHR_extended_flags，均逐项核对原因。

`core14-graphicsfuzz` 在 Alpine 客体上通过固定清单全部 757 项，包含嵌套 switch 退出、片元终止、工作组屏障控制流和算术边界。快照恢复后时间线推进到 3。

`core14-reinterpolation` 通过 2 项。质心或当前采样点的显式插值与相同限定符的普通读取共用插值结果。

`core14-assembly-layout` 通过 5 项。布局分析前展开装饰组，识别 HLSL 计数器与语义元数据，并在声明可变指针的计算模块上处理非 16 字节对齐的存储数组索引。

本地未发布候选 ICD 使用待验收的 1.4.7.1 元数据，`core14-driver-properties` 的 5 项字段检查通过。此记录仅验证查询行为，全量验收仍须在同一候选构建下完成。

`core14-ubo-final-layout` 通过 12 项有符号 16 位标量 UBO 测试，覆盖实例数组、std430 单块与顶点、片元和双阶段读取。

`core14-projected-mip` 通过全部 12 项二维投影纹理片元测试。对使用隐式 LOD 的单实例索引三角形列表，在没有顶点写入、图元编号和反馈等冲突时按三角形提交，最多拆分 4096 个图元。

`core14-ldexp-half` 通过 3 项。对半精度 ldexp 的 16 位有符号指数逐分量符号扩展到 32 位。

`core14-deferred-swapchain` 通过 FIFO、mailbox 两种多交换链延迟绑定。其余 5 种呈现模式逐项核对未支持原因。1.4 候选配置公布单设备组命令的 KHR 别名。

`core14-ubo-cross-stage` 通过 4 项随机 16 位 UBO 布局。共享绑定若在一阶段需要只读存储缓冲区，另一阶段同步使用相同的绑定类型。

`core14-ubo-shared-narrow` 通过 100 项随机 16 位标量、向量、数组和实例数组 UBO 布局测试。

`core14-mapping-image` 通过 34 项。候选配置为 RGBA16_UINT 和 RGBA32_UINT 线性图像提供传输能力，覆盖两种映射入口的隐式解除映射以及 32 项清除读回。

`core14-volatile-atomic` 通过 7 项。保留带 Volatile 的存储缓冲区原子操作，覆盖队列族作用域的比较交换、自增、自减和读写。

`core14-index-access` 在 Metal 上通过 2 项直接和间接索引绘制，另 51 项逐项核对了 robustness2、间接计数、多重绘制及几何和曲面细分阶段的缺失原因。浏览器 84 项检查通过，其中 6 项核对 8、16、32 位索引在绑定末端和超大 firstIndex 下的像素。同次客体启动恢复了等待中的快照，timeline 到达 3，双平面、别名和 4,243,456 字节缓冲区读回通过。

并发分片直接挂载同一只读 ISO，避免后启动的分片新增硬链接改变 ctime。真实清单介质的文件身份回归通过。全量测试的前 3 个分片在后续分片启动后全部完成快照验收。

分片 3 和 5 暴露了 11 项 SPIR-V 失败。修正未使用的 OpUndef ID 与字面量冲突、无指针 ArrayStride 的标量及定长数组求差、图形着色器的窄整数结构体索引。独立构建 `core14-pointer-layout` 的 27 项均通过，快照恢复后 timeline 为 3。旧构建的分片不能并入新构建的最终验收。

将模板立方体视图转换为二维面数组时保留原始 aspect。`core14-stencil-cubes` 在 D24S8、D32S8 和 S8 上通过 3 项片元采样，另外 3 项核对了 CTS 计算渲染器的格式限制。恢复后 timeline 为 3。

分片 6 的 CTS 结果未报错，但渲染器检测到辅助调用查询管线创建失败；分片 7 的子组内存屏障用例直接失败。对单调用子组允许子组作用域的 OpMemoryBarrier 和显式坐标存储图像读写。`core14-helper-barriers` 从 8/9 提升到 9/9，渲染器未报错，快照恢复后 timeline 为 3。

分片 8 暴露的未绑定深度模板清除不再创建空渲染管线。构建 `b1fbeb670fac8a20fb23` 通过 `core14-unbound-clears` 32 项，WebGPU 无校验错误。保留计算并移除不参与执行的 UniformId 装饰后，`core14-uniform-id` 5 项通过。两次快照恢复后 timeline 均为 3。

分片 8 的嵌套 UBO 用例 18 复用了独立块与数组元素的类型。WGSL 将 8 字节结构体补齐到 16 字节后，绑定下限同步使用补齐后的大小。`core14-ubo-nested16` 的 25 项均读回全白图像，快照恢复后 timeline 为 3。

分片 9 的 D32_SFLOAT 阴影采样在隐式 LOD 下使用最近邻过滤。先替换边界外的深度，再执行深度比较。`core14-shadow-replacement` 从 1,024 个错误像素恢复到整帧通过，快照重放后 timeline 为 3。

分片 10 的索引变换反馈按有效拓扑和重启状态拆分完整图元，逐实例写入顶点并累计计数器。`core14-xfb-restart` 的 4 种组合都通过顶点顺序和 240 字节计数检查。恢复后 timeline 为 3。

分片 10 的多平面纹理现在将可变格式标志传给各平面。`core14-plane-views` 在双平面和三平面 4:2:0 图像上覆盖 R8、RG8 和 R16 兼容视图，24 项计算和片元采样全部通过，恢复后 timeline 为 3。

分片 11 的 RenderPass2 未使用附件清除也触发旧构建的 WebGPU 附件错误。`core14-unbound-clears2` 覆盖 32 项，修复后全部通过且无渲染器错误，恢复后 timeline 为 3。

分片 12 中的辅助调用查询允许在入口基本块首次读取辅助状态之前计算导数，遇到调用或分支即结束该判定。`core14-helper-vote` 的 6 项 GLSL 和 30 项子组投票通过且无管线错误，恢复后 timeline 为 3。

分片 15 的二维数组按子通道逐层创建视图。可变格式附件在首次创建视图且所有层尚未写入时选定后备格式，释放被替换的各层多采样纹理。`core14-mutable-array` 从 18 项通过、486 项失败恢复到 504 项全部通过，快照恢复后 timeline 为 3。

分片 15 的独立描述符集用例 5 在顶点捕获阶段超出存储缓冲区上限。捕获阶段单独打包存储范围，光栅化阶段按自身上限校验。`core14-independent-sets` 的 20 项全部通过，快照恢复后 timeline 为 3。

分片 15 的采样器按值传参曾触发 SPIR-V InvalidId(18)。转译器将图像与采样器分别传入函数，在每个采样点重新组合。原始 Amber 用例 `core14-sampler-param` 通过绿色像素检查，恢复后 timeline 为 3。

分片 15 的 `core14-no-contraction` 验证带 NoContraction 装饰的运算单独舍入，避免乘加融合。计算、顶点和片元 9 项，以及两个 16 位计算着色器结构体索引均通过，恢复后 timeline 为 3。

候选配置 `6e51f3707a04` 的 Venus 1.4.0 和 lavapipe 1.4.354 各通过 11 项客体测试，恢复后 timeline 为 3。`dec19-inventory` 中的 65 个核心特性和 423 个核心格式条目均满足查询要求，104 个核心属性均有客体查询值。属性阈值和具体执行行为仍需结合 CTS 核对。固定版本的 `vktImageMutableTests.cpp` 对直连 DRM 场景在实例扩展列表中查找设备扩展 `VK_EXT_physical_device_drm`，故保留相应 NotSupported 记录，不将其计作执行通过。

### P4　运行完整 CTS，再开放已验证组合

在客体编译或交叉编译固定 release 的 Linux `deqp-vk`，保留其运行时数据、mustpass 主清单及引用的所有子清单。用实际出货的内核、Mesa、v86 和浏览器后端，显式只加载 Venus ICD。首轮跑定向清单定位错误。发布候选按该 CTS tag 的 README 跑所有适用的 mustpass 配置、种子和 WSI 配置。分片遵循该 tag 的 fraction/mandatory 规则。合并 QPA 后核对每个配置的预期用例与实际结果，列出失败、超时、崩溃、警告和 NotSupported 的原因。所有强制项都须有执行证据。可选项的 NotSupported 要与能力清单相符。[Khronos Vulkan CTS 运行与提交说明](https://github.com/KhronosGroup/VK-GL-CTS/blob/main/external/vulkancts/README.md)

每个发布组合都要给出以下三项证据。

- 客体用 Venus ICD 创建 1.4 实例，读取目标物理设备的 API、feature 链和 limits，以该设备成功提交图形与计算工作。宿主记录与之对应的 WebGPU adapter 和实际执行的 VX 批次。
- 全量 CTS 清单、QPA 和汇总可重现，零未解释缺项、零未解决失败或超时。保留 v86、Mesa、CTS 的提交或包散列，浏览器/操作系统/后端、完整命令、配置、种子和分片编号。
- 旧 1.1 客体、WSI、快照和共享前端的回归通过。随后将候选配置的自动启用条件、公开的设备能力及遗留差异更新到设备文档。

正式对外宣称 Khronos conformant 还须按其流程完成提交并获接受。验收记录分别列出内部 CTS 状态和官方状态。[Khronos 合规产品名录](https://www.khronos.org/conformance/adopters/conformant-products/vulkan)

#### P4 内部验收通过（2026-12-20）

本次发布组合为 Alpine 3.24.4 x86_64、Mesa Venus 26.1.6 候选 ICD、Chrome 159.0.8154.108 和 Apple M1 Pro Metal。固定版 Linux README 指定 vk-default，默认种子为 0。重新审计了 P3 同构建的 16 份 QPA，3,215,124 项完整匹配，24,196 个必过项通过。原生窗口系统未纳入本组合。无窗口表面 WSI 有 123 项 Pass、3,905 项 NotSupported。四种配置均验证了获取图像、快照恢复、呈现与改变尺寸后重建交换链。共享前端、设备和传输回归通过。

安装盘运行器仅在完整指纹匹配时自动启用 1.4，已验证改变内存配置回退至 1.1。其他启动路径维持原版本。未提交 Khronos 官方认证。[验收记录](../../tests/acceptance/venus/p4-progress.json) · [复现方式](../../tests/acceptance/venus/README.md#p4-linux-release-checks)

## 测试用例放在哪里

下表中的“新增”指实施时拟建的位置。复用已有运行器，同一故障在能重现它的最低一层保留小用例。涉及驱动与宿主交互时，再保留一个客体端到端用例。

| 层级 | 位置与粒度 | 验收依据 |
| --- | --- | --- |
| Venus 字节流 | 扩展 `tools/venus_oracle/oracle.c`、`tests/devices/venus_protocol_vectors.txt` 和 `tests/devices/venus_protocol.js` | 对照 Mesa C 生成的请求和解码的回复。覆盖 pNext、数组、64 位掩码与时间线值，含跨过 JS 安全整数边界的有效值。 |
| 设备模型 | 扩展 `tests/devices/virtio_gpu_venus.js`。用例增多时按资源、能力、同步拆到同目录，并接入 `make devices-test` | 假渲染器可控制完成顺序。断言队列、返回码、启用的 features、内存和快照状态。 |
| VX 与着色器 | 扩展 `tests/glbridge/vx_transfer_browser_test.html`。新增同目录的绑定、子组、local read 页面及最小 shader fixtures。已有 `vx_corpus_browser_test.html` 可重播采集的管线 | 在真实 WebGPU device 上读回字节或像素。保存出错的 SPIR-V、WGSL、流水线布局及浏览器错误。管线创建成功只覆盖编译环节。 |
| Linux 客体和 WSI | 扩展 `tests/x64/vktest.c`、`tests/x64/vktest_shaders/`、`tests/x64/linux_gpu.mjs`。按功能注册可单独运行的 case | 同一个二进制分别跑 Venus、lavapipe。整数和无歧义的颜色逐值断言。浮点、光栅边缘按规范容差或允许集合判定。WSI 另测 acquire/present、resize、重建和快照。 |
| CTS | 新增 `tests/x64/vulkan-cts/` 存放 runner、固定版本、开发子集清单和聚合规则。上游 mustpass 从该 tag 取得 | 定向、分片和发布全量共用同一客体入口，输出原始 QPA、每例状态、退出码、时长及设备身份。 |
| 应用与验收记录 | 在拟建的 `tests/x64/dxvk/` 保存 3DMark06 的运行配置和脚本，复用现有 `.3dr` 结果解析器。在 `tests/acceptance/venus/` 保存已完成运行的摘要 | 摘要记录六项计分测试的状态、分数、设备身份、输入散列和复现命令。安装介质、原始结果和帧捕获保存在本地。[结果解析器](../../tests/glbridge/d3d_3dmark_result.py) · [验收记录约定](../../tests/acceptance/README.md) |

每个 testcase 使用稳定 ID，记录需求条款或应用版本、前置 feature/limit、输入与调用顺序、预期结果、比较方法、运行层和失败附件。

| 用例 ID | 输入与观测 | 通过条件 |
| --- | --- | --- |
| `caps14.create-device` | 对同一设备查询核心 feature 链，启用一项已提供能力。另一次请求一项未提供的可选特性 | 第一次建成设备并执行相关工作。第二次返回 `VK_ERROR_FEATURE_NOT_PRESENT`。 |
| `sync2.compute-copy-host` | 计算写入固定序列，barrier2 后复制到已映射缓冲，提交并等待 timeline。CPU 按内存类型完成所需的 invalidate | CPU 逐字节读到预期序列。延迟 GPU 完成时，等待不会提前结束。 |
| `bindings.seven-sets-push256` | 从 set 0–6 及最后 4 字节 push constants 取值。两次 draw 只改变最高 set 和最后 4 字节 | 两块输出各自匹配预先计算的值，未改的绑定保持有效。 |
| `render14.local-read` | 在同一 dynamic rendering 实例中写入两种已知颜色。设定合法的本地读依赖和附件索引映射，再用片元着色器读取 | 不同位置读到上一阶段写入的对应像素。参考驱动和 Venus 均满足预期。 |
| `dxvk24.null-and-robust` | 启用 robustness2，读空的 storage buffer 描述符。另测对绑定范围完全越界的对齐标量读写，范围外预置哨兵并满足报告的鲁棒性对齐 | 读取得零。写入不修改哨兵或其他对象。 |
| `snapshot.pending-submit` | 保存含有等待中提交的客体，恢复后发出信号，写一帧并回读 | 提交恰好完成一次，timeline、缓冲内容和帧结果与未中断运行相符。 |
| `dxvk24.3dmark06.scored` | 用固定的 Wine、DXVK 和配置在 Venus 上运行 3DMark06 默认计分套件，解析本次生成的 `.3dr` | 4 个图形场景和 2 个 CPU 测试均完成，4 个图形场景各有画面证据，结果含总分和 3 个分项分数。 |

**运行频率。** 每个相关 PR 跑协议、设备、变更涉及的 WebGPU 用例和最小 guest smoke。夜间按功能分片跑定向 CTS、两个 ICD 的客体差分、WSI/快照。候选发布跑完整 mustpass、旧 1.1 配置和共享模型回归。CTS 的每个失败先单例重跑并保留首次 QPA，再将最小行为沉淀到上表对应的层级。缺少 GPU、客体材料或用例被跳过时，记录为未执行。

## 如何开始跑

开发和 3DMark06 验收使用 Alpine Linux 3.24 x86_64 Virtual 版。系统盘为 `~/Desktop/Code/retro-gaming-site/linux/alpine-virt-3.24-x86_64.img`，采用 BIOS/MBR、ext4 和 8 GiB 稀疏 raw 格式。串口 `ttyS0`（115200）可用 `root` 空密码登录。使用异步磁盘的基线运行器把写入放在内存中。要跨启动保存自己的修改，请在镜像副本上启用磁盘写回。

**制作和运行 P0 系统盘。** 从仓库根目录执行。首条命令准备 APK 缓存，可单独用于已有镜像的主机。`alpine_disk.mjs` 供首次制作使用，需要 QEMU x86_64、qemu-img、bsdtar，以及访问 Alpine 和 DXVK 下载源。它校验固定 ISO、DXVK 和包签名，成功启动并验证持久化后才发布镜像，遇到已有输出时退出。构建时安装的软件版本和签名仓库索引哈希保存在客体的 `/var/lib/v86/`。从镜像站重新取包时，以实际包版本和新镜像的散列标记该次运行。

```sh
node tools/alpine_repo.mjs --set disk
node tools/alpine_disk.mjs
```

用同一镜像分别启动硬件和软件 WebGPU 基线，每次都会经两个客体 ICD 运行用例。使用自定义包缓存时，将 `GPU_APK_REPO` 指向该缓存里的 `disk-repo/`。两次运行分别保留日志与状态，以实际检测到的 WebGPU 适配器判定硬件或软件类型。[镜像构建器](../../tools/alpine_disk.mjs) · [能力清单生成说明](../../tests/acceptance/venus/README.md)

```sh
export GPU_SYSTEM_DISK="$HOME/Desktop/Code/retro-gaming-site/linux/alpine-virt-3.24-x86_64.img"
export GPU_ADAPTER=virtio_gpu GPU_LEVEL=venus GPU_RENDERER=chrome GPU_SCENARIO=venus
GPU_OUT=build/venus-baseline/metal node tests/x64/linux_gpu.mjs
GL_SWIFTSHADER=1 GPU_OUT=build/venus-baseline/swiftshader node tests/x64/linux_gpu.mjs
unset GPU_SYSTEM_DISK
```

**设备、浏览器与 Live ISO 回归。** 以下命令从已构建的 v86 仓库根目录执行。浏览器测试需要可用的 Chromium/WebGPU 和已构建的 Naga WASM。客体准备会下载固定 Alpine ISO 与包，宿主还需 `bsdtar`、Clang、Rust LLD 和 Naga CLI。[客体准备说明](../gpu-devices.md#linux-guests) · [客体运行器](../../tests/x64/linux_gpu.mjs)

```sh
node tests/devices/venus_protocol.js
node tests/devices/virtio_gpu_venus.js
make glbridge
node tests/glbridge/gl_multipass_browser_runner.js vx_transfer_browser_test.html

X64_LINUX_PREPARE_ONLY=1 node tests/x64/linux_boot.mjs
node tools/alpine_repo.mjs
GPU_ADAPTER=virtio_gpu GPU_LEVEL=venus GPU_RENDERER=chrome GPU_SCENARIO=venus \
  GPU_OUT=build/venus-baseline/vktest node tests/x64/linux_gpu.mjs
GPU_ADAPTER=virtio_gpu GPU_LEVEL=venus GPU_RENDERER=chrome GPU_SCENARIO=vkcube \
  GPU_OUT=build/venus-baseline/vkcube node tests/x64/linux_gpu.mjs
```

CTS 命令示例在 **P4 准备好的客体内**运行。`CTS_MUSTPASS` 指向固定 tag 的 `external/vulkancts/mustpass/main` 目录。在 `deqp-vk` 和测试数据的运行目录执行。这个命令演示一次清单运行，发布时仍需执行该 tag 指定的完整配置集。

```sh
export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json
vulkaninfo --summary
./deqp-vk --deqp-caselist-file="${CTS_MUSTPASS}/vk-default.txt" \
  --deqp-log-filename=venus-vk14.qpa
```

## 3DMark06 的应用验收

1. **固定环境。** 使用 3DMark06 Advanced Edition 1.2.0，设置为 1280×1024、无抗锯齿、Optimal 过滤。x86_64 Linux 客体使用能运行 32 位 Windows 程序的 Wine，加载 DXVK 2.4 的 `x32/d3d9.dll`（Wine 中设置 `d3d9` 为 native）。保存 Wine/DXVK 版本、DLL 散列和 DXVK 日志，确认基准进程选中 Mesa Venus 设备。仓库已有同版 3DMark06 的 Metal 运行记录，可对照设置、场景和结果文件格式。[历史验收记录](../../tests/acceptance/d3d/stage6-6-validation.json) · [DXVK 安装说明](https://github.com/doitsujin/dxvk/blob/v2.4/README.md)
2. **跑完六项计分测试。** 两项 SM2.0 场景为 Return to Proxycon、Firefly Forest，两项 HDR/SM3.0 场景为 Canyon Flight、Deep Freeze。逐场景保存渲染帧，对照相近进度的参考画面检查几何、纹理、阴影和光照。两项 CPU 测试按各自完成状态判定，允许低帧率。记录各场景 FPS，供相同配置后续比较。[UL 场景说明](https://benchmarks.ul.com/legacy-benchmarks) · [仓库运行记录](../../tests/acceptance/d3d/stage6-6-validation.json)
3. **判定与定位。** 保存本次运行生成的 `.3dr`，从仓库根目录运行 `python3 tests/glbridge/d3d_3dmark_result.py run.3dr result.json`。核对全部六项均已完成、四个图形场景画面正确、总分及 SM2.0、HDR/SM3.0、CPU 三项分数均有效。崩溃、测试跳过、画面持续全黑或设备丢失均记为失败。保留第一个失败场景、DXVK/VX 日志和实际帧，用相同 Wine 与 DXVK 配置切换到 lavapipe 单独复测该场景。[结果解析器](../../tests/glbridge/d3d_3dmark_result.py)
