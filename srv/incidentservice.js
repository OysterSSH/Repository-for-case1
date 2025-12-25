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

    // ===== 新增：服务启动时自动同步 S/4 数据 =====
    srv.on('served', async () => {
        console.log('========================================');
        console.log('正在从 S/4 系统同步数据...');
        console.log('========================================');
        try {
            await syncS4Data();
            console.log('✓ S/4 数据同步完成');
            console.log('========================================');
        } catch (error) {
            console.error('✗ S/4 数据同步失败:', error.message);
            console.error('========================================');
            // 即使同步失败也不影响服务启动
        }
    });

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

            // 4. 映射并插入新数据
            const newRecords = items.map(item => {
                // 计算总价值
                const quantity = parseFloat(item.menge || 0);
                const unitPrice = parseFloat(item.netpr || 0);
                const totalValue = (quantity * unitPrice).toFixed(2);

                // 解析日期（只取日期部分）
                const parseDate = (dateStr) => {
                    if (!dateStr) return null;
                    return dateStr.split('T')[0];
                };

                // 根据交货日期判断优先级
                const determinePriority = (deliveryDate) => {
                    if (!deliveryDate) return '3_low';
                    const today = new Date();
                    const delivery = new Date(deliveryDate);
                    const diffDays = Math.floor((delivery - today) / (1000 * 60 * 60 * 24));
                    
                    if (diffDays < 7) return '1_high';      // 7天内交货 - 高优先级
                    if (diffDays < 30) return '2_medium';   // 30天内交货 - 中优先级
                    return '3_low';                          // 30天以上 - 低优先级
                };

                const record = {
                    identifier: item.banfn,                          // 采购申请号
                    requestDate: parseDate(item.badat),              // 采购申请日期
                    material: item.matnr,                            // 物料号
                    shortText: item.txz01,                           // 短文本描述
                    purchaseQuantity: quantity,                      // 采购数量
                    purchaseOrder: item.ebeln,                       // 采购订单号
                    project: item.ebelp,                             // 采购订单项目号
                    totalValue: totalValue,                          // 总价值
                    deliveryDate: parseDate(item.eindt),             // 交货日期
                    deliveryAddress: item.werks || 'S/4HANA',        // 工厂作为交货地址
                    
                    // 新增：三个缺失的日期字段映射
                    modifyDate: parseDate(item.aedat),               // 修改日期 (aedat)
                    approvalDate: parseDate(item.frgdt),             // 审批日期 (frgdt)
                    orderDate: parseDate(item.budat),                // 下单日期 (budat)
                    
                    // 关联字段
                    orderUnit_code: item.meins || 'KG',              // 订单单位
                    currency_code: item.waers || 'CNY',              // 货币
                    supplier_ID: item.lifnr,                         // 供应商
                    
                    // 状态字段
                    requestStatus_code: item.elikz === 'true' ? 'approved' : 'new',
                    priority_code: determinePriority(parseDate(item.eindt)),

                    // 新增：保存原始 CPI 数据用于 AI 分析
                    cpiRawData: JSON.stringify({
                        bnfpo: item.bnfpo,
                        banfn: item.banfn,
                        ebelp: item.ebelp,
                        ebeln: item.ebeln,
                        eindt: item.eindt,
                        zpordt: item.zpordt,
                        badat: item.badat,
                        matkl: item.matkl,
                        aedat: item.aedat,
                        frgdt: item.frgdt,
                        werks: item.werks,
                        budat: item.budat
                    }),
                    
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

            insertedRequests.forEach(pr => {
                // 保证时间线主键唯一：同一采购申请可能有多个项目/行项目
                const idBase = `${pr.identifier || pr.ID}_${pr.project || pr.purchaseOrder || ''}`;
                const reqDate = pr.requestDate || pr.createdAt || new Date().toISOString();
                const approvalDate = pr.approvalDate || addDays(reqDate, 2);
                const orderCreateDate = pr.orderDate || addDays(approvalDate, 5);
                const orderApproveDate = addDays(orderCreateDate, 5);
                const deliveryDate = pr.deliveryDate || addDays(orderApproveDate, 30);

                const steps = [
                    { idx: 1, text: '采购申请提交', start: reqDate, end: reqDate },
                    { idx: 2, text: '采购申请审批', start: reqDate, end: approvalDate },
                    { idx: 3, text: '采购订单创建', start: approvalDate, end: orderCreateDate },
                    { idx: 4, text: '采购订单审批', start: orderCreateDate, end: orderApproveDate },
                    { idx: 5, text: '采购订单收货', start: orderApproveDate, end: deliveryDate }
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
                    timelines.push({
                        id: `${idBase}_${step.idx}`,
                        text: step.text,
                        type: 'task',
                        startTime: new Date(step.start).toISOString(),
                        endTime: new Date(endTime).toISOString(),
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

    // ===== 修改：在服务 READ 之前触发同步 =====
    let isDataSynced = false;
    
    srv.before('READ', 'PurchaseRequests', async (req) => {
        if (!isDataSynced) {
            console.log('========================================');
            console.log('首次读取数据，正在从 S/4 系统同步数据...');
            console.log('========================================');
            try {
                await syncS4Data();
                isDataSynced = true;
                console.log('✓ S/4 数据同步完成');
                console.log('========================================');
            } catch (error) {
                console.error('✗ S/4 数据同步失败:', error.message);
                console.error('========================================');
                // 即使同步失败也允许继续读取（可能有旧数据）
            }
        }
    });

    // ===== 新增：获取 AI Core Access Token =====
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
- 采购单据信息：包含banfn（采购申请）、bnfpo（申请项）、ebeln（采购订单）、ebelp（订单项）、eindt（交货日期）、matkl（物料组）、werks（工厂）、badat（采购申请日期）、frgdt（购申请审批日期）、aedat（采购订单日期）、zpordt（采购订单审批日期）、budat（实际收货日期）字段。具体单据信息如下：${JSON.stringify(documentInfo)}

- 物料基准采购时间表：需包含werks（工厂）、matkl（物料组）、zavpht1（阶段1基准天数）、zavpht2（阶段2基准天数）、zavpht3（阶段3基准天数）、zavpht4（阶段4基准天数）、ztavph（总平均执行天数）、zyem（年月）字段及对应值。具体基准时间表如下：${JSON.stringify(baselineTime)}

二、执行规则与边界
1. 所有日期计算为自然日差值；
2. 按"阶段超期→总体超期"的顺序执行；
3. 阶段划分如下：阶段1=采购申请创建到采购申请审批；阶段2=采购申请审批到采购订单创建；阶段3=采购订单创建到采购订单审批；阶段4=采购订单审批到采购收货。

三、任务执行步骤
1. 提取关键日期：BADAT、FRGDT、AEDAT、ZPORDT、BUDAT、EINDT；
2. 计算阶段实际天数：
- 阶段1：FRGDT - BADAT
- 阶段2：AEDAT - FRGDT
- 阶段3：ZPORDT - AEDAT
- 阶段4：BUDAT - ZPORDT
3. 计算计划执行天数：EINDT - BADAT；
4. 计算总实际执行天数：阶段1+阶段2+阶段3+阶段4；
5. 判断阶段超期：
- 实际天数 > 对应ZAVPHT → 红色，否则绿色；
6. 判断总体超期：
- 若（计划执行天数 - 总实际执行天数） < ZTAVPH → 红色预警；
- 若（计划执行天数 - ZTAVPH） ≥ 0：
  - 无阶段超期 → 绿色；
  - 1个阶段超期 → 黄色预警；
  - 2个及以上阶段超期 → 红色预警。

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

            // 3. 调用 AI Core API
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
                    max_tokens: 2000,
                    temperature: 0.7
                },
                timeout: 60000
            });

            // 4. 解析 AI 返回结果
            const aiResponse = response.data.choices[0].message.content;
            
            // 尝试从返回内容中提取 JSON
            let aiResult;
            try {
                // 如果返回的是纯 JSON
                aiResult = JSON.parse(aiResponse);
            } catch (e) {
                // 如果返回的是包含 JSON 的文本，尝试提取
                const jsonMatch = aiResponse.match(/\{[\s\S]*\}/);
                if (jsonMatch) {
                    aiResult = JSON.parse(jsonMatch[0]);
                } else {
                    throw new Error('AI 返回格式无法解析');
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
            const username = 'sb-8fa18f5e-a0bc-4dfd-8d9e-0db94f224631!b517022|it-rt-isuite-eu-prem-01!b410603';
            const password = '7e079c33-b35d-42bf-bc76-38cbbb038f78$KOEvWQ6c6kqNVkQs--tZPeYlPZHFKaSDXfVg184otL0=';
            const auth = Buffer.from(`${username}:${password}`).toString('base64');

            // 2. 遍历每条记录进行分析
            for (const record of purchaseRequests) {
                try {
                    console.log(`\n→ 分析单据: ${record.identifier}`);
                    
                    // 解析原始 CPI 数据
                    const documentInfo = JSON.parse(record.cpiRawData || '{}');
                    
                    // 获取年月（格式：YYYYMM）
                    const requestDate = new Date(documentInfo.badat);
                    const zyem = '202511'; // 固定为202512以匹配基准时间数据
                    
                    // 2.1 调用 AVPHT CPI 获取基准时间
                    console.log(`  → 获取物料组 ${documentInfo.matkl} 的基准时间...`);
                    const baselineResponse = await axios({
                        method: 'post',
                        url: 'https://isuite-eu-prem-01.it-cpi026-rt.cfapps.eu10-002.hana.ondemand.com/http/case1/AVPHT',
                        headers: {
                            'Authorization': `Basic ${auth}`,
                            'Content-Type': 'application/json'
                        },
                        data: {
                            matkl: documentInfo.matkl,
                            werks: documentInfo.werks,
                            zyem: zyem
                        },
                        timeout: 30000
                    });

                    const baselineTime = baselineResponse.data.Zi_MM_AVPHT.Zi_MM_AVPHTType;
                    console.log(`  ✓ 基准时间获取成功`);

                    // 2.2 调用 AI Core 进行分析
                    console.log(`  → 调用 AI Core 进行分析...`);
                    const aiResult = await analyzeWithAICore(documentInfo, baselineTime);
                    console.log(`  ✓ AI 分析完成，返回结果:`, JSON.stringify(aiResult));

                    // 2.3 更新数据库记录 - 直接使用AI返回的颜色值，不做映射
                    await UPDATE(PurchaseRequests)
                        .set({
                            aiAnalysisResult: JSON.stringify(aiResult),
                            overallColor: aiResult.overall.color,  // 直接使用：red/yellow/green
                            overallExplanation: aiResult.overall.Explanation,
                            stage1Color: aiResult['each stage situation'].stage1,  // 直接使用：red/green
                            stage2Color: aiResult['each stage situation'].stage2,  // 直接使用：red/green
                            stage3Color: aiResult['each stage situation'].stage3,  // 直接使用：red/green
                            stage4Color: aiResult['each stage situation'].stage4   // 直接使用：red/green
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
