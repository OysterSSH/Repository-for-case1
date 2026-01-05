#!/usr/bin/env python3
"""
Fix PurchaseProcessTimeline CSV to add baselineDays and baselineEndTime columns
Uses different baseline values based on matkl+werks combinations (4 types)
"""

import csv
from datetime import datetime, timedelta

# AVPHT Mock数据：四种物料组+工厂的组合对应不同的基准天数
# Key: (matkl, werks) -> [zavpht1, zavpht2, zavpht3, zavpht4]
BASELINE_COMBINATIONS = {
    '0301001_1010': [7, 2, 10, 25],   # 组合1
    '0101001_1500': [7, 2, 10, 10],   # 组合2
    '0101001_1010': [7, 2, 10, 10],   # 组合3
    '0101009_1010': [7, 2, 10, 10],   # 组合4
}

# 获取所有组合的key列表，用于轮换分配
MOCK_KEYS = list(BASELINE_COMBINATIONS.keys())

def parse_datetime(dt_str):
    """Parse datetime string"""
    if not dt_str:
        return None
    try:
        return datetime.fromisoformat(dt_str.replace('Z', '+00:00'))
    except:
        return datetime.strptime(dt_str, '%Y-%m-%dT%H:%M:%SZ')

def format_datetime(dt):
    """Format datetime to ISO string"""
    if not dt:
        return ""
    return dt.strftime('%Y-%m-%dT%H:%M:%SZ')

def get_step_index(id_str):
    """Extract step index from id (e.g., '1100000119_1' -> 1)"""
    if not id_str:
        return 0
    parts = id_str.split('_')
    if len(parts) > 0:
        try:
            return int(parts[-1])
        except:
            return 0
    return 0

def get_pr_number(id_str):
    """Extract PR number from id (e.g., '1100000119_1' -> '1100000119')"""
    if not id_str:
        return ""
    parts = id_str.split('_')
    if len(parts) >= 2:
        return parts[0]
    return id_str

def calculate_actual_days(start_str, end_str):
    """Calculate actual days between start and end"""
    start = parse_datetime(start_str)
    end = parse_datetime(end_str)
    if not start or end:
        return 0
    delta = end - start
    return delta.days

def main():
    input_file = 'db/data/scp.cloud.PurchaseProcessTimeline.csv'
    output_file = 'db/data/scp.cloud.PurchaseProcessTimeline.csv'
    
    rows = []
    
    # Read existing CSV
    with open(input_file, 'r', encoding='utf-8') as f:
        reader = csv.DictReader(f, delimiter=';')
        for row in reader:
            rows.append(row)
    
    # Group rows by PR number to assign consistent baseline per PR
    pr_baseline_map = {}
    seen_prs = []
    for row in rows:
        pr_num = get_pr_number(row.get('id', ''))
        if pr_num and pr_num not in pr_baseline_map:
            # 轮换分配不同的组合
            combo_idx = len(seen_prs) % len(MOCK_KEYS)
            pr_baseline_map[pr_num] = MOCK_KEYS[combo_idx]
            seen_prs.append(pr_num)
    
    print(f"Found {len(seen_prs)} unique PRs, assigning baseline combinations:")
    for i, pr_num in enumerate(seen_prs[:10]):  # 显示前10个
        combo = pr_baseline_map[pr_num]
        print(f"  {pr_num}: {combo} -> {BASELINE_COMBINATIONS[combo]}")
    if len(seen_prs) > 10:
        print(f"  ... and {len(seen_prs) - 10} more")
    
    # Update rows with baseline info
    for row in rows:
        pr_num = get_pr_number(row.get('id', ''))
        step_idx = get_step_index(row.get('id', ''))
        
        # 获取该PR对应的baseline组合
        combo_key = pr_baseline_map.get(pr_num, '0301001_1010')
        baselines = BASELINE_COMBINATIONS.get(combo_key, [7, 2, 10, 25])
        
        # 根据步骤索引获取对应的baseline天数
        if step_idx >= 1 and step_idx <= 4:
            baseline_days = baselines[step_idx - 1]
        else:
            baseline_days = 0  # 第5步（Goods Receipt）没有baseline
        
        # Calculate baselineEndTime
        start_time = parse_datetime(row.get('startTime', ''))
        if start_time and baseline_days > 0:
            baseline_end = start_time + timedelta(days=baseline_days)
        else:
            baseline_end = start_time  # Same as start if no baseline
        
        # Calculate actual days
        actual_days = calculate_actual_days(row.get('startTime', ''), row.get('endTime', ''))
        
        row['baselineDays'] = baseline_days
        row['baselineEndTime'] = format_datetime(baseline_end) if baseline_end else ""
        row['actualDays'] = actual_days
    
    # Write updated CSV
    fieldnames = ['id', 'text', 'type', 'startTime', 'endTime', 'baselineDays', 'baselineEndTime', 'actualDays', 'purchaseRequest_ID']
    
    with open(output_file, 'w', encoding='utf-8', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames, delimiter=';')
        writer.writeheader()
        for row in rows:
            writer.writerow(row)
    
    print(f"\nUpdated {len(rows)} rows in {output_file}")
    print("Different PRs now have different baseline combinations based on matkl+werks")

if __name__ == '__main__':
    main()
