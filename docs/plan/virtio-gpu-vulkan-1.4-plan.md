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

### P4　运行完整 CTS，再开放已验证组合

在客体编译或交叉编译固定 release 的 Linux `deqp-vk`，保留其运行时数据、mustpass 主清单及引用的所有子清单。用实际出货的内核、Mesa、v86 和浏览器后端，显式只加载 Venus ICD。首轮跑定向清单定位错误。发布候选按该 CTS tag 的 README 跑所有适用的 mustpass 配置、种子和 WSI 配置。分片遵循该 tag 的 fraction/mandatory 规则。合并 QPA 后核对每个配置的预期用例与实际结果，列出失败、超时、崩溃、警告和 NotSupported 的原因。所有强制项都须有执行证据。可选项的 NotSupported 要与能力清单相符。[Khronos Vulkan CTS 运行与提交说明](https://github.com/KhronosGroup/VK-GL-CTS/blob/main/external/vulkancts/README.md)

每个发布组合都要给出以下三项证据。

- 客体用 Venus ICD 创建 1.4 实例，读取目标物理设备的 API、feature 链和 limits，以该设备成功提交图形与计算工作。宿主记录与之对应的 WebGPU adapter 和实际执行的 VX 批次。
- 全量 CTS 清单、QPA 和汇总可重现，零未解释缺项、零未解决失败或超时。保留 v86、Mesa、CTS 的提交或包散列，浏览器/操作系统/后端、完整命令、配置、种子和分片编号。
- 旧 1.1 客体、WSI、快照和共享前端的回归通过。随后将候选配置的自动启用条件、公开的设备能力及遗留差异更新到设备文档。

正式对外宣称 Khronos conformant 还须按其流程完成提交并获接受。验收记录分别列出内部 CTS 状态和官方状态。[Khronos 合规产品名录](https://www.khronos.org/conformance/adopters/conformant-products/vulkan)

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
