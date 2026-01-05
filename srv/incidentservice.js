const cds = require("@sap/cds");
const axios = require('axios');

/**
 * Enumeration values for FieldControlType
 * @see https://github.com/SAP/odata-vocabularies/blob/master/vocabularies/Common.md#FieldControlType
 */
const FieldControl = {
    Mandatory: 7,
    Optional: 3,
    ReadOnly: 1,
    Inapplicable: 0,
  };
  
module.exports = cds.service.impl(async function (srv) {
    const {
        PurchaseRequests,
        Individual,
        Supplier,
        Priority,
        RequestStatus,
        OrderUnit,
        Currency,
        PurchaseProcessTimeline
    } = srv.entities;

    // ===== 数据同步标志 =====
    let isDataSynced = false;
    let isSyncing = false;
    let syncPromise = null;  // 保存正在进行的同步Promise

    // ===== 新增：同步 S/4 数据的函数 =====
    async function syncS4Data() {
        try {
            // 1. 调用 CPI 接口
            console.log('→ 正在调用 CPI 接口...');
            const username = 'sb-8fa18f5e-a0bc-4dfd-8d9e-0db94f224631!b517022|it-rt-isuite-eu-prem-01!b410603';
            const password = '7e079c33-b35d-42bf-bc76-38cbbb038f78$KOEvWQ6c6kqNVkQs--tZPeYlPZHFKaSDXfVg184otL0=';
            const auth = Buffer.from(`${username}:${password}`).toString('base64');

            const response = await axios({
                method: 'get',
                url: 'https://isuite-eu-prem-01.it-cpi026-rt.cfapps.eu10-002.hana.ondemand.com/http/case1/EKPO',
                headers: {
                    'Authorization': `Basic ${auth}`,
                    'Content-Type': 'application/json'
                },
                timeout: 30000 // 30秒超时
            });

            console.log('✓ CPI 接口调用成功');

            // 2. 解析返回的 JSON 数据
            const data = response.data;
            
            if (!data.Zi_MM_EKPO || !data.Zi_MM_EKPO.Zi_MM_EKPOType) {
                throw new Error("CPI 返回的数据格式不符合预期");
            }

            const items = data.Zi_MM_EKPO.Zi_MM_EKPOType;
            console.log(`→ 收到 ${items.length} 条记录`);
            console.log('→ CPI 原始数据示例:', JSON.stringify(items[0]).substring(0, 500));
            
            // 显示第一条记录的所有日期字段用于调试
            console.log('\n=== 第一条记录的日期字段 ===');
            console.log(`  BADAT (采购申请日期): ${items[0].badat}`);
            console.log(`  FRGDT (申请审批日期): ${items[0].frgdt}`);
            console.log(`  AEDAT (订单修改日期): ${items[0].aedat}`);
            console.log(`  ZPORDT (订单审批日期): ${items[0].zpordt}`);
            console.log(`  EINDT (计划交付日期): ${items[0].eindt}`);
            console.log('===========================\n');
            
            // 显示所有记录的物料组和工厂用于AVPHT API调试
            console.log('\n=== 所有记录的物料组(matkl)和工厂(werks) ===');
            const matklWerksSet = new Set();
            items.forEach((item, index) => {
                const key = `matkl=${item.matkl}, werks=${item.werks}`;
                matklWerksSet.add(key);
                if (index < 5) { // 显示前5条详细信息
                    console.log(`  记录${index + 1}: banfn=${item.banfn}, matkl=${item.matkl}, werks=${item.werks}`);
                }
            });
            console.log(`\n→ 去重后的物料组和工厂组合 (共 ${matklWerksSet.size} 种):`);
            matklWerksSet.forEach(combination => {
                console.log(`  ${combination}`);
            });
            console.log('==========================================\n');

            // 3. 清空现有数据
            await DELETE.from(PurchaseRequests);
            await DELETE.from(PurchaseProcessTimeline);
            console.log('✓ 已清空原有数据');

            // 3.1 确保 Supplier 主数据存在（部分 CPI 数据只带供应商编号 lifnr，没有名称）
            const supplierIds = [...new Set(items.map(item => item.lifnr).filter(Boolean))];
            if (supplierIds.length) {
                console.log(`→ 校验/补齐 ${supplierIds.length} 个供应商主数据`);
                const upserts = supplierIds.map(lifnr => ({
                    ID: lifnr,
                    name: lifnr,              // 无名称时用编号占位，至少能在 UI 展示
                    contactPerson: 'N/A',
                    email: 'N/A',
                    phone: 'N/A'
                }));
                await UPSERT.into(Supplier).entries(upserts);
                console.log('✓ 供应商主数据已补齐');
            }

            // 4. 直接使用 CPI 原始数据，但日期需要转换为 Date 类型格式
            // CPI 返回什么就存什么，但日期字段需要符合 CAP Date 类型要求
            const newRecords = items.map(item => {
                // 转换日期格式：从 "2025-11-01T00:00:00.000" 转为 "2025-11-01"
                const parseDate = (dateStr) => {
                    if (!dateStr) return null;
                    // 如果包含 'T'，只取日期部分
                    return dateStr.includes('T') ? dateStr.split('T')[0] : dateStr;
                };

                const record = {
                    // ===== 完全使用 CPI 原始值 =====
                    identifier: item.banfn,                          // banfn
                    purchaseOrder: item.ebeln,                       // ebeln
                    project: item.bnfpo,                             // bnfpo
                    material: item.matnr,                            // matnr
                    shortText: item.txz01,                           // txz01
                    purchaseQuantity: item.menge,                    // menge - 原始值
                    totalValue: item.netpr,                          // netpr - 原始值
                    
                    // ===== 日期字段 - 转换为 CAP Date 格式 (YYYY-MM-DD) =====
                    requestDate: parseDate(item.badat),              // badat
                    approvalDate: parseDate(item.frgdt),             // frgdt
                    modifyDate: parseDate(item.aedat),               // aedat
                    orderDate: parseDate(item.zpordt),               // zpordt
                    deliveryDate: parseDate(item.eindt),             // eindt
                    
                    // ===== 其他字段 - 完全保持原始值 =====
                    deliveryAddress: item.werks,                     // werks
                    orderUnit_code: item.meins,                      // meins
                    currency_code: item.waers,                       // waers
                    supplier_ID: item.lifnr,                         // lifnr
                    
                    // ===== 状态字段 =====
                    requestStatus_code: item.elikz === 'true' ? 'approved' : 'new',
                    priority_code: '3_low',

                    // ===== 保存完整原始 CPI 数据用于 AI 分析 =====
                    cpiRawData: JSON.stringify(item),                // 保存完整原始数据
                    
                    // 关键：设置为Active Entity，不是Draft
                    IsActiveEntity: true,
                    HasActiveEntity: false,
                    HasDraftEntity: false
                };
                
                return record;
            });

            // 5. 批量插入数据（绕过Draft机制直接插入Active记录）
            const insertResult = await INSERT.into(PurchaseRequests).entries(newRecords);
            console.log(`✓ 成功插入 ${newRecords.length} 条Active记录`);

            // 6. 为每条采购单生成甘特时间线（基于已有日期推算，避免前端空白）
            const insertedRequests = await SELECT.from(PurchaseRequests).columns('*');
            const timelines = [];

            const addDays = (dateStr, days) => {
                const d = new Date(dateStr);
                if (isNaN(d)) return null;
                d.setDate(d.getDate() + days);
                return d.toISOString();
            };

            // AVPHT Mock数据：四种物料组+工厂的组合对应不同的基准天数
            const baselineMockData = {
                '0301001_1010': { zavpht1: 7, zavpht2: 2, zavpht3: 10, zavpht4: 25 },  // 默认
                '0101001_1500': { zavpht1: 7, zavpht2: 2, zavpht3: 10, zavpht4: 10 },
                '0101001_1010': { zavpht1: 7, zavpht2: 2, zavpht3: 10, zavpht4: 10 },
                '0101009_1010': { zavpht1: 7, zavpht2: 2, zavpht3: 10, zavpht4: 10 }
            };
            const mockKeys = Object.keys(baselineMockData);

            insertedRequests.forEach((pr, index) => {
                // 保证时间线主键唯一：同一采购申请可能有多个项目/行项目
                const idBase = `${pr.identifier || pr.ID}_${pr.project || pr.purchaseOrder || ''}`;
                
                // 使用真实的CPI日期，而不是虚拟计算的日期
                const reqDate = pr.requestDate || new Date().toISOString();              // badat
                const approvalDate = pr.approvalDate || addDays(reqDate, 2);             // frgdt
                const orderCreateDate = pr.modifyDate || addDays(approvalDate, 5);       // aedat (订单创建日期)
                const orderApproveDate = pr.orderDate || addDays(orderCreateDate, 5);    // zpordt (订单审批日期)
                const deliveryDate = pr.deliveryDate || addDays(orderApproveDate, 30);   // eindt

                // 从 CPI 原始数据获取 matkl 和 werks，或使用轮换分配
                let matkl = '0301001';
                let werks = '1010';
                
                if (pr.cpiRawData) {
                    try {
                        const cpiData = JSON.parse(pr.cpiRawData);
                        matkl = cpiData.matkl || '0301001';
                        werks = cpiData.werks || '1010';
                    } catch (e) {
                        // 解析失败，使用轮换分配
                        const mockKey = mockKeys[index % mockKeys.length];
                        const parts = mockKey.split('_');
                        matkl = parts[0];
                        werks = parts[1];
                    }
                } else {
                    // 无CPI数据时，轮换分配四种组合
                    const mockKey = mockKeys[index % mockKeys.length];
                    const parts = mockKey.split('_');
                    matkl = parts[0];
                    werks = parts[1];
                }
                
                // 根据组合获取基准天数
                const mockKey = `${matkl}_${werks}`;
                const baseline = baselineMockData[mockKey] || baselineMockData['0301001_1010'];
                
                console.log(`  → PR ${pr.identifier}: matkl=${matkl}, werks=${werks}, baseline=[${baseline.zavpht1}, ${baseline.zavpht2}, ${baseline.zavpht3}, ${baseline.zavpht4}]`);

                // 计算总baseline（前4个阶段之和）
                const totalBaseline = baseline.zavpht1 + baseline.zavpht2 + baseline.zavpht3 + baseline.zavpht4;
                
                // AI分析的4个阶段一一对应到前4个显示步骤：
                // 步骤1: PR Submission → AI阶段1 (stage1)
                // 步骤2: PR Approval → AI阶段2 (stage2)
                // 步骤3: PO Creation → AI阶段3 (stage3)
                // 步骤4: PO Approval → AI阶段4 (stage4)
                // 步骤5: Goods Receipt → 显示整个流程的总时长（从开始到结束）
                
                const steps = [
                    { idx: 1, text: 'PR Submission', start: reqDate, end: approvalDate, baseline: baseline.zavpht1 },
                    { idx: 2, text: 'PR Approval', start: approvalDate, end: orderCreateDate, baseline: baseline.zavpht2 },
                    { idx: 3, text: 'PO Creation', start: orderCreateDate, end: orderApproveDate, baseline: baseline.zavpht3 },
                    { idx: 4, text: 'PO Approval', start: orderApproveDate, end: deliveryDate, baseline: baseline.zavpht4 },
                    // Goods Receipt显示整个流程的总时长（从reqDate到deliveryDate），baseline为所有阶段之和
                    { idx: 5, text: 'Goods Receipt', start: reqDate, end: deliveryDate, baseline: totalBaseline }
                ];

                steps.forEach(step => {
                    // 确保时间存在且顺序合理
                    if (!step.start) return;
                    let endTime = step.end || step.start;
                    const startTime = new Date(step.start);
                    const endTimeDate = new Date(endTime);
                    if (endTimeDate < startTime) {
                        endTime = new Date(startTime.getTime() + 24 * 60 * 60 * 1000).toISOString();
                    }
                    
                    // 计算实际天数
                    const actualDays = Math.ceil((new Date(endTime) - new Date(step.start)) / (1000 * 60 * 60 * 24));
                    
                    // 计算baselineEndTime（从startTime加上baselineDays天）
                    const baselineDays = step.baseline || 0;
                    const baselineEndTime = new Date(startTime.getTime() + baselineDays * 24 * 60 * 60 * 1000);
                    
                    // 只添加一条记录，包含基准天数和实际天数，在前端同一行显示两个条
                    timelines.push({
                        id: `${idBase}_${step.idx}`,
                        text: step.text,
                        type: 'task',
                        startTime: new Date(step.start).toISOString(),
                        endTime: new Date(endTime).toISOString(),
                        baselineDays: baselineDays,
                        baselineEndTime: baselineEndTime.toISOString(),
                        actualDays: actualDays,
                        purchaseRequest_ID: pr.ID
                    });
                });
            });

            if (timelines.length) {
                await INSERT.into(PurchaseProcessTimeline).entries(timelines);
                console.log(`✓ 甘特时间线生成 ${timelines.length} 条`);
            } else {
                console.warn('! 未生成甘特时间线，检查日期数据');
            }

            return true;
        } catch (error) {
            console.error('✗ 同步 S/4 数据时出错:', error.message);
            if (error.response) {
                console.error('  响应状态:', error.response.status);
                console.error('  响应数据:', JSON.stringify(error.response.data).substring(0, 200));
            }
            throw error;
        }
    }

    // ===== 在首次 READ 之前触发同步 =====
    srv.before('READ', 'PurchaseRequests', async (req) => {
        if (!isDataSynced) {
            if (!isSyncing) {
                // 第一个请求触发同步
                isSyncing = true;
                console.log('========================================');
                console.log('首次读取数据，正在从 S/4 系统同步数据...');
                console.log('========================================');
                
                syncPromise = (async () => {
                    try {
                        await syncS4Data();
                        isDataSynced = true;
                        console.log('✓ S/4 数据同步完成');
                        console.log('========================================');
                    } catch (error) {
                        console.error('✗ S/4 数据同步失败:', error.message);
                        console.error('========================================');
                        throw error;
                    } finally {
                        isSyncing = false;
                        syncPromise = null;
                    }
                })();
            }
            
            // 所有请求都等待同步完成
            if (syncPromise) {
                await syncPromise;
            }
        }
    });

    // ===== Obtain AI Core Access Token =====
    async function getAICoreToken() {
        try {
            const response = await axios({
                method: 'post',
                url: 'https://test-a2diuda5.authentication.eu12.hana.ondemand.com/oauth/token',
                params: {
                    grant_type: 'client_credentials'
                },
                auth: {
                    username: 'sb-a5721416-598e-46ac-a6bf-83c9294e23a6!b1227529|xsuaa_std!b318061',
                    password: 'aab8b06b-0ec4-425c-b35a-5db7db52e6df$peMRv-hUvsxsAhmImP1NqlF1XSvwWpFODy9RBUALamo='
                },
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            });
            
            return response.data.access_token;
        } catch (error) {
            console.error('获取 AI Core Token 失败:', error.message);
            throw error;
        }
    }

    // ===== 新增：调用 AI Core API 进行分析 =====
    async function analyzeWithAICore(documentInfo, baselineTime) {
        try {
            // 1. 获取 Access Token
            const accessToken = await getAICoreToken();
            
            // 2. 构建 Prompt
            const prompt = `你现在需要扮演采购流程超期预警分析师，核心任务是根据采购单据信息和物料基准采购时间表，判断采购单据是否需要超期预警，并输出结构化结果。以下是具体要求：

一、输入信息
- 采购单据信息：包含banfn（采购申请）、bnfpo（申请项）、ebeln（采购订单）、ebelp（订单项）、eindt（交货日期）、matkl（物料组）、werks（工厂）、badat（采购申请日期）、frgdt（购申请审批日期）、aedat（采购订单日期）、zpordt（采购订单审批日期）字段。具体单据信息如下：${JSON.stringify(documentInfo)}

- 物料基准采购时间表：需包含werks（工厂）、matkl（物料组）、zavpht1（阶段1基准天数）、zavpht2（阶段2基准天数）、zavpht3（阶段3基准天数）、zavpht4（阶段4基准天数）、ztavph（总平均执行天数）、zyem（年月）字段及对应值。具体基准时间表如下：${JSON.stringify(baselineTime)}

二、执行规则与边界
1. 所有日期计算为自然日差值；
2. 判断逻辑：只看各阶段是否超期，不比较总天数；
3. 阶段划分如下：阶段1=采购申请创建到采购申请审批(BADAT到FRGDT)；阶段2=采购申请审批到采购订单创建(FRGDT到AEDAT)；阶段3=采购订单创建到采购订单审批(AEDAT到ZPORDT)；阶段4=采购订单审批到计划交付日期(ZPORDT到EINDT)。

三、任务执行步骤
1. 提取关键日期：BADAT、FRGDT、AEDAT、ZPORDT、EINDT；
2. 计算阶段实际天数：
- 阶段1：FRGDT - BADAT
- 阶段2：AEDAT - FRGDT
- 阶段3：ZPORDT - AEDAT
- 阶段4：EINDT - ZPORDT（从订单审批到计划交付）
3. 判断阶段超期：
- 实际天数 > 对应ZAVPHT → 红色，否则绿色；
4. 判断Overall颜色（唯一判断标准：超期阶段数量）：
  - 无阶段超期 → 绿色。原因说明示例："顺利进行：各阶段均未超期"；
  - 1个阶段超期 → 黄色预警。原因说明示例："一般紧急：某阶段已超期，建议关注"；
  - 2个及以上阶段超期 → 红色预警。原因说明示例："非常紧急：多个阶段超期，需立即处理"。

重要：在Explanation中只说明哪些阶段超期，不要提及总天数、实际执行天数、ztavph等统计数据。

四、输出格式要求
必须以JSON格式输出：{
  "overall": {
    "color": "red/yellow/green",
    "Explanation": "具体原因描述"
  },
  "each stage situation": {
    "stage1": "red/green",
    "stage2": "red/green",
    "stage3": "red/green",
    "stage4": "red/green"
  }
}`;

            // 3. Call AI Core API
            console.log('  → 正在调用 AI Core API...');
            const response = await axios({
                method: 'post',
                url: 'https://api.ai.intprod-eu12.eu-central-1.aws.ml.hana.ondemand.com/v2/inference/deployments/dcaee3dbfe6229c1/chat/completions?api-version=2023-05-15',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                    'AI-Resource-Group': 'default'
                },
                data: {
                    messages: [
                        {
                            role: 'user',
                            content: prompt
                        }
                    ],
                    frequency_penalty: 0,
                    presence_penalty: 0,
                    //max_completion_tokens: 2000
                },
                timeout: 120000
            });

            console.log('  → AI Core 响应状态:', response.status);
            console.log('  → AI Core 响应结构:', JSON.stringify(response.data).substring(0, 300));
            
            const aiResponse = response.data.choices?.[0]?.message?.content || '';
            console.log('  → AI原始返回内容:', aiResponse ? aiResponse.substring(0, 500) : '(空)');
            
            
            let aiResult;
            try {
                
                aiResult = JSON.parse(aiResponse);
            } catch (e) {
                // 清理AI返回内容：移除markdown代码块标记、前后空白等
                let cleanedResponse = aiResponse
                    .replace(/```json\s*/g, '')  // 移除 ```json
                    .replace(/```\s*/g, '')       // 移除 ```
                    .trim();
                
                try {
                    // 再次尝试解析清理后的内容
                    aiResult = JSON.parse(cleanedResponse);
                } catch (e2) {
                    // 如果还是失败，尝试提取第一个完整的JSON对象
                    const jsonMatch = cleanedResponse.match(/\{[\s\S]*\}/);
                    if (jsonMatch) {
                        try {
                            aiResult = JSON.parse(jsonMatch[0]);
                        } catch (e3) {
                            console.error('  ✗ JSON解析失败，原始内容:', aiResponse);
                            throw new Error('AI 返回格式无法解析');
                        }
                    } else {
                        console.error('  ✗ 无法找到JSON格式，原始内容:', aiResponse);
                        throw new Error('AI 返回格式无法解析');
                    }
                }
            }

            return aiResult;
        } catch (error) {
            console.error('AI Core 分析失败:', error.message);
            if (error.response) {
                console.error('  响应状态:', error.response.status);
                console.error('  响应数据:', JSON.stringify(error.response.data).substring(0, 500));
            }
            throw error;
        }
    }

    // ===== 新增：AI 分析 Action =====
    srv.on('performAIAnalysis', async (req) => {
        try {
            console.log('========================================');
            console.log('开始执行 AI 分析...');
            console.log('========================================');

            // 1. 获取所有采购申请记录
            const purchaseRequests = await SELECT.from(PurchaseRequests);
            console.log(`→ 找到 ${purchaseRequests.length} 条记录需要分析`);

            const results = [];

            // 2. 遍历每条记录进行分析
            for (const record of purchaseRequests) {
                try {
                    console.log(`\n→ 分析单据: ${record.identifier}`);
                    
                    // 解析原始 CPI 数据
                    const documentInfo = JSON.parse(record.cpiRawData || '{}');
                    
                    // 调用 AVPHT CPI 获取基准时间
                    const matkl = documentInfo.matkl || '0301001';
                    const werks = documentInfo.werks || '1010';
                    console.log(`  → 获取物料组 ${matkl} 工厂 ${werks} 的基准时间...`);
                    
                    // Mock数据（当CPI调用失败时使用）- 基于Postman实际返回的4种组合
                    const baselineMockData = {
                        '0301001_1010': { werks: '1010', matkl: '0301001', zavpht1: '7', zavpht2: '2', zavpht3: '10', zavpht4: '25', ztavph: '44', zyem: '202511' },
                        '0101001_1500': { werks: '1500', matkl: '0101001', zavpht1: '7', zavpht2: '2', zavpht3: '10', zavpht4: '10', ztavph: '29', zyem: '202511' },
                        '0101001_1010': { werks: '1010', matkl: '0101001', zavpht1: '7', zavpht2: '2', zavpht3: '10', zavpht4: '10', ztavph: '29', zyem: '202511' },
                        '0101009_1010': { werks: '1010', matkl: '0101009', zavpht1: '7', zavpht2: '2', zavpht3: '10', zavpht4: '10', ztavph: '29', zyem: '202511' }
                    };
                    
                    let baselineTime = null;

                    try {
                        // 使用 GET 方法调用 AVPHT CPI
                        const username = 'sb-8fa18f5e-a0bc-4dfd-8d9e-0db94f224631!b517022|it-rt-isuite-eu-prem-01!b410603';
                        const password = '7e079c33-b35d-42bf-bc76-38cbbb038f78$KOEvWQ6c6kqNVkQs--tZPeYlPZHFKaSDXfVg184otL0=';

                        const baselineResponse = await axios({
                            method: 'get',
                            url: 'https://isuite-eu-prem-01.it-cpi026-rt.cfapps.eu10-002.hana.ondemand.com/http/case1/AVPHT',
                            headers: {
                                'Authorization': `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
                                'Content-Type': 'application/json'
                            },
                            params: {
                                matkl: matkl,
                                werks: werks,
                                zyem: '202511'
                            },
                            timeout: 60000
                        });

                        if (baselineResponse.data) {
                            baselineTime = baselineResponse.data;
                            console.log(`  ✓ 基准时间获取成功:`, JSON.stringify(baselineTime));
                        }
                    } catch (cpiError) {
                        console.error(`  ✗ AVPHT CPI调用失败: ${cpiError.message}`);
                        if (cpiError.response) {
                            console.error(`  Response status: ${cpiError.response.status}`);
                            console.error(`  Response data:`, cpiError.response.data);
                        }
                        
                        // 使用mock数据作为fallback
                        const mockKey = `${matkl}_${werks}`;
                        baselineTime = baselineMockData[mockKey] || baselineMockData['0301001_1010'];
                        console.log(`  → 使用Mock数据作为fallback:`, JSON.stringify(baselineTime));
                    }

                    if (!baselineTime) {
                        throw new Error('基准时间数据为空');
                    }

                    // 调用 AI Core 进行分析
                    console.log(`  → 调用 AI Core 进行分析...`);
                    const aiResult = await analyzeWithAICore(documentInfo, baselineTime);
                    console.log(`  ✓ AI 分析完成，返回结果:`, JSON.stringify(aiResult));

                    // 2.3 根据 AI 分析结果映射优先级
                    let priorityCode = '3_low'; // 默认低优先级
                    if (aiResult.overall.color === 'red') {
                        priorityCode = '1_high'; // 红色 -> 高优先级
                    } else if (aiResult.overall.color === 'yellow') {
                        priorityCode = '2_medium'; // 黄色 -> 中优先级
                    } else if (aiResult.overall.color === 'green') {
                        priorityCode = '3_low'; // 绿色 -> 低优先级
                    }
                    console.log(`  → 映射优先级: ${aiResult.overall.color} -> ${priorityCode}`);

                    // 2.4 更新数据库记录
                    await UPDATE(PurchaseRequests)
                        .set({
                            aiAnalysisResult: JSON.stringify(aiResult),
                            overallColor: aiResult.overall.color,  // red/yellow/green
                            overallExplanation: aiResult.overall.Explanation,
                            priority_code: priorityCode,  // 根据 AI 分析结果更新优先级
                            stage1Color: aiResult['each stage situation'].stage1,  // red/green
                            stage2Color: aiResult['each stage situation'].stage2,  // red/green
                            stage3Color: aiResult['each stage situation'].stage3,  // red/green
                            stage4Color: aiResult['each stage situation'].stage4   // red/green
                        })
                        .where({ ID: record.ID });
                    
                    console.log(`  ✓ 数据库更新完成，颜色值已保存:`, {
                        overall: aiResult.overall.color,
                        stage1: aiResult['each stage situation'].stage1,
                        stage2: aiResult['each stage situation'].stage2,
                        stage3: aiResult['each stage situation'].stage3,
                        stage4: aiResult['each stage situation'].stage4
                    });

                    results.push({
                        identifier: record.identifier,
                        success: true,
                        result: aiResult
                    });






                    
                } catch (error) {
                    console.error(`  ✗ 单据 ${record.identifier} 分析失败:`, error.message);
                    // 即使失败也标记为已处理，避免重复尝试
                    await UPDATE(PurchaseRequests)
                        .set({
                            overallColor: 'gray',
                            overallExplanation: `分析失败: ${error.message}`
                        })
                        .where({ ID: record.ID });
                    results.push({
                        identifier: record.identifier,
                        success: false,
                        error: error.message
                    });
                }
            }

            console.log('\n========================================');
            console.log(`AI 分析完成！成功: ${results.filter(r => r.success).length}/${results.length}`);
            console.log('========================================');

            return {
                success: true,
                message: `AI 分析完成！成功分析 ${results.filter(r => r.success).length} 条记录`,
                results: results
            };

        } catch (error) {
            console.error('AI 分析过程出错:', error.message);
            req.error(500, `AI 分析失败: ${error.message}`);
        }
    });

    //read/edit event hook after read  of entity 'PurchaseRequests'
    srv.after(["READ", "EDIT"], "PurchaseRequests", setTechnicalFlags);
    srv.after("READ", "PurchaseRequests", setPriorityCriticality);
    srv.before("SAVE", "PurchaseRequests", validatePurchaseRequest);

    /**
     * Set technical flags, used for controlling UI behaviour, on the 'PurchaseRequests' entity
     *
     * @param PurchaseRequests { PurchaseRequests | PurchaseRequests[] } (Array of) PurchaseRequests
     */
    function setTechnicalFlags(PurchaseRequests) {

        function _setFlags(purchaseRequest) {
            purchaseRequest.isDraft = !purchaseRequest.IsActiveEntity;
            // field control on the 'identifier' property
            if (purchaseRequest.IsActiveEntity) {
                purchaseRequest.identifierFieldControl = FieldControl.Optional;
            } else if (purchaseRequest.HasActiveEntity) {
                purchaseRequest.identifierFieldControl = FieldControl.ReadOnly;
            } else {
                purchaseRequest.identifierFieldControl = FieldControl.Mandatory;
            }
        }

        if (Array.isArray(PurchaseRequests)) {
            PurchaseRequests.forEach(_setFlags);
        } else {
            _setFlags(PurchaseRequests);
        }
    };

    /**
     * Set priority criticality used for display in LR table
     *
     * @param PurchaseRequests { PurchaseRequests | PurchaseRequests[] } (Array of) PurchaseRequests
     */
    function setPriorityCriticality(PurchaseRequests) {

        function _setCriticality(purchaseRequest) {
            if (purchaseRequest.priority) {
                purchaseRequest.priority.criticality = parseInt(purchaseRequest.priority.code);
            }
        }

        if (Array.isArray(PurchaseRequests)) {
            PurchaseRequests.forEach(_setCriticality);
        } else {
            _setCriticality(PurchaseRequests);
        }
    }

    /**
     * Validate a 'purchaseRequest' entry
     *
     * @param req   Request
     */
    function validatePurchaseRequest(req) {
        // check mandatory properties
        if (!req.data.identifier) {
            req.error(400, "Enter a Purchase Request Identifier", "in/identifier");
        }
        if (!req.data.material) {
            req.error(400, "Enter a Material Number", "in/material");
        }
        if (!req.data.purchaseQuantity || req.data.purchaseQuantity <= 0) {
            req.error(400, "Enter a valid Purchase Quantity", "in/purchaseQuantity");
        }
    }
})
