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
        Currency
    } = srv.entities;

    // ===== 新增：服务启动时自动同步 S/4 数据 =====
    srv.on('init', async () => {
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
            console.log('✓ 已清空原有数据');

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

                return {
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
                    
                    // 关联字段
                    orderUnit_code: item.meins || 'KG',              // 订单单位
                    currency_code: item.waers || 'CNY',              // 货币
                    supplier_ID: item.lifnr,                         // 供应商
                    
                    // 状态字段
                    requestStatus_code: item.elikz === 'true' ? 'approved' : 'new',
                    priority_code: determinePriority(parseDate(item.eindt))
                };
            });

            // 5. 批量插入数据
            await INSERT.into(PurchaseRequests).entries(newRecords);
            console.log(`✓ 成功插入 ${newRecords.length} 条记录`);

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
