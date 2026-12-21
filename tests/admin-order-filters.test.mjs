import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const api=readFileSync(new URL('../app/api/admin/orders/route.ts',import.meta.url),'utf8');
const dashboard=readFileSync(new URL('../app/admin/dashboard.tsx',import.meta.url),'utf8');
const ui=readFileSync(new URL('../app/admin/order-manager.tsx',import.meta.url),'utf8');
test('server combines search, inclusive requested date and status OR',()=>{
 assert.match(api,/\$in: statuses/);
 assert.match(api,/requested_date: \{/);
 assert.match(api,/\$gte: from/);
 assert.match(api,/\$lte: to/);
 assert.match(api,/\.\.\.textQuery, \.\.\.dateQuery/);
});
test('UI preserves combined filters across refresh and pagination',()=>{
 assert.match(ui,/const filterParams =/);
 assert.match(ui,/statuses:selectedStatuses\.join/);
 assert.match(ui,/offset=0&/);
 assert.match(ui,/const requestedOffset = nextOffset/);
 assert.match(ui,/const requestedFilters = filterParams\(\)/);
 assert.match(ui,/requestedOffset/);
 assert.match(ui,/\[query, selectedStatuses, dateMode, startDate, endDate\]/);
});
test('tomorrow and next two days have explicit inclusive bounds',()=>{
 assert.match(ui,/dateMode === 'next2' \? addDays\(today, 2\)/);
 assert.match(ui,/Next 2 days \(tomorrow \+ following day\)/);
});

test('calendar dates reject impossible days and counts are server-side',()=>{
 assert.match(api,/function validCalendarDate/);
 assert.match(api,/parsed\.toISOString\(\)\.slice\(0, 10\) === value/);
 assert.match(api,/!validCalendarDate\(from\)/);
 assert.match(api,/!validCalendarDate\(to\)/);
 assert.match(api,/countDocuments\(query\)/);
 assert.match(api,/totalMatching,/);
 assert.match(ui,/setTotalMatching/);
});

test('dashboard uses global counts and leaves count-free tabs unadorned',()=>{
 assert.match(dashboard,/Orders:data\.totalOrders/);
 assert.doesNotMatch(dashboard,/data\.orders\.length/);
 assert.match(dashboard,/tabCounts\[t\] !== undefined/);
 assert.match(dashboard,/pendingOrders=\{data\.pendingOrders\}/);
 assert.match(ui,/\{pendingOrders\} pending orders/);
 assert.doesNotMatch(ui,/pending in loaded orders/);
 assert.equal((ui.match(/onCountsChange\(json\.totalOrders, json\.pendingOrders\)/g)||[]).length,2);
 assert.match(ui,/if \(saved\) await refresh\(\)/);
 assert.match(ui,/setEditing\(false\);await refresh\(\)/);
 assert.match(dashboard,/BulkOrderCreator onCreated=\{load\}/);
});
