import { ApiPromise, WsProvider } from '@polkadot/api';
import { Twox256 } from '@polkadot-api/substrate-bindings';
import { Codec } from '@polkadot/types/types';

// Configuration
const RELAY_URL = "wss://rpc.ibp.network/paseo";
//const RELAY_URL = "ws://localhost:8000";
const CORETIME_URL = "wss://sys.ibp.network/coretime-paseo";
const CORE_DESCRIPTORS_STATE_KEY = "0x638595eebaa445ce03a13547bece90e704e6ac775a3245623103ffec2cb2c92f";

// Types for core data
type CoreTaskMapping = Record<number, (number | string)[] | string>;
type TaskCoresMapping = Record<number, number[]>;
type WorkplanData = Record<number, Array<{ timeslice: number; schedule: any }>>;
type LeaseData = Record<number, any>;

/**
 * Calculate Twox256 hash of core ID
 */
function calculateCoreIdHash(coreId: number): string {
  // Convert core ID to bytes (32-bit little-endian)
  const coreIdBytes = new Uint8Array(4);
  const view = new DataView(coreIdBytes.buffer);
  view.setUint32(0, coreId, true); // little-endian
  
  // Calculate twox256 hash - Twox256 is a direct function
  const hash = Twox256(coreIdBytes);
  
  // Convert to hex string
  return Array.from(hash)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Get all CoreDescriptors using getEntries
 */
async function getAllCoreDescriptors(api: ApiPromise): Promise<number> {
  console.log("Step 1: Getting all CoreDescriptors entries...");
  
  try {
    const entries = await api.query.coretimeAssignmentProvider.coreDescriptors.entries();
    console.log(`Found ${entries.length} CoreDescriptor entries`);
    return entries.length;
  } catch (error) {
    console.error("Failed to get CoreDescriptors entries:", error);
    return 0;
  }
}

/**
 * Query individual CoreDescriptor by ID
 */
async function queryCoreDescriptor(
  api: ApiPromise,
  coreId: number
): Promise<any> {
  try {
    const coreData = await api.query.coretimeAssignmentProvider.coreDescriptors(coreId);
    return coreData.toJSON();
  } catch (error) {
    console.warn(`Failed to query core ${coreId}:`, error);
    return null;
  }
}

/**
 * Extract task assignments from core data
 */
function extractTaskAssignments(coreData: any): (number | string)[] {
  const assignments: (number | string)[] = [];
  
  if (!coreData || !coreData.currentWork || !coreData.currentWork.assignments) {
    return assignments;
  }
  
  const coreAssignments = coreData.currentWork.assignments;
  
  for (const assignment of coreAssignments) {
    if (assignment && assignment[0]) {
      if (assignment[0].task !== undefined) {
        assignments.push(assignment[0].task);
      } else if (assignment[0].pool !== undefined) {
        assignments.push("Pool");
      }
    }
  }
  
  return assignments;
}

/**
 * Main logic to get core-to-task mapping
 */
async function getCoreTaskMapping(api: ApiPromise): Promise<CoreTaskMapping> {
  const coreTaskMapping: CoreTaskMapping = {};
  
  // Step 1: Get all CoreDescriptors entries to determine total count
  const totalCores = await getAllCoreDescriptors(api);
  
  if (totalCores === 0) {
    console.log("❌ No cores found!");
    return coreTaskMapping;
  }
  
  console.log(`\nStep 2: Found ${totalCores} cores. Querying each individually...`);
  
  // Step 2: Query each CoreDescriptor individually from 0 to length
  for (let coreId = 0; coreId < totalCores; coreId++) {
    try {
      const coreData = await queryCoreDescriptor(api, coreId);
      
      if (!coreData) {
        coreTaskMapping[coreId] = "No data";
        continue;
      }
      
      // Step 3: Extract task assignments from core data
      const assignments = extractTaskAssignments(coreData);
      
      if (assignments.length > 0) {
        coreTaskMapping[coreId] = assignments;
      } else {
        coreTaskMapping[coreId] = "No tasks assigned";
      }
      
    } catch (error) {
      console.warn(`Failed to process core ${coreId}:`, error);
      coreTaskMapping[coreId] = `Query failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    
    // Small delay to avoid overwhelming the RPC
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  
  return coreTaskMapping;
}

/**
 * Find tasks that have multiple cores assigned
 */
function findTasksWithMultipleCores(coreTaskMapping: CoreTaskMapping): TaskCoresMapping {
  const taskCoresMapping: TaskCoresMapping = {};
  
  // Build task -> cores mapping (only for numeric task IDs, skip pools)
  for (const [coreId, assignments] of Object.entries(coreTaskMapping)) {
    if (Array.isArray(assignments)) {
      for (const assignment of assignments) {
        if (typeof assignment === 'number') {
          if (!taskCoresMapping[assignment]) {
            taskCoresMapping[assignment] = [];
          }
          taskCoresMapping[assignment].push(parseInt(coreId));
        }
        // Skip "Pool" strings for duplicate detection
      }
    }
  }
  
  // Filter to only tasks with multiple cores
  const duplicateTasks: TaskCoresMapping = {};
  for (const [taskId, cores] of Object.entries(taskCoresMapping)) {
    if (cores.length > 1) {
      duplicateTasks[parseInt(taskId)] = cores;
    }
  }
  
  return duplicateTasks;
}

/**
 * Get workplan data from coretime parachain
 */
async function getWorkplanData(api: ApiPromise): Promise<WorkplanData> {
  console.log("Step 3: Getting workplan from coretime parachain...");
  
  try {
    const workplanEntries = await api.query.broker.workplan.entries();
    console.log(`Found ${workplanEntries.length} workplan entries`);
    
    const workplanData: WorkplanData = {};
    
    for (const [key, value] of workplanEntries) {
      // For StorageDoubleMap, key.args contains the two key parameters
      const keyArgs = key.args;
      if (!keyArgs || keyArgs.length < 1) {
        console.warn('Invalid key structure:', keyArgs);
        continue;
      }
      
      // The keyArgs[0] is actually an array containing [timeslice, coreIndex]
      const keyPair = keyArgs[0];
      if (!Array.isArray(keyPair) || keyPair.length < 2) {
        console.warn('Invalid key pair structure:', keyPair);
        continue;
      }
      
      const timeslice = keyPair[0];
      const coreIndex = keyPair[1];
      const schedule = value.toJSON();
      
      const coreId = coreIndex.toNumber();
      const timesliceNum = timeslice.toNumber();
      
      if (!workplanData[coreId]) {
        workplanData[coreId] = [];
      }
      
      workplanData[coreId].push({
        timeslice: timesliceNum,
        schedule: schedule
      });
    }
    
    // Sort entries by timeslice for each core
    for (const coreId in workplanData) {
      workplanData[coreId].sort((a, b) => a.timeslice - b.timeslice);
    }
    
    return workplanData;
  } catch (error) {
    console.error("Failed to get workplan data:", error);
    return {};
  }
}

/**
 * Get leases data from coretime parachain
 */
async function getLeasesData(api: ApiPromise): Promise<LeaseData> {
  console.log("Step 4: Getting leases from coretime parachain...");
  
  try {
    // Check if leases has .entries() method (StorageMap) or is a single value (StorageValue)
    if (api.query.broker.leases.entries) {
      // StorageMap - has entries
      const leasesEntries = await api.query.broker.leases.entries();
      console.log(`Found ${leasesEntries.length} lease entries`);
      
      const leasesData: LeaseData = {};
      
      for (const [key, value] of leasesEntries) {
        const keyArgs = key.args;
        if (!keyArgs || keyArgs.length < 1) {
          console.warn('Invalid lease key structure:', keyArgs);
          continue;
        }
        
        const paraId = keyArgs[0].toNumber();
        const leaseInfo = value.toJSON();
        
        leasesData[paraId] = leaseInfo;
      }
      
      return leasesData;
    } else {
      // StorageValue - single value
      const leasesValue = await api.query.broker.leases();
      const leasesJson = leasesValue.toJSON();
      
      const leasesData: LeaseData = {};
      
      // If it's an array or object of leases, parse it
      if (Array.isArray(leasesJson)) {
        console.log(`Found ${leasesJson.length} leases`);
        leasesJson.forEach((lease: any, index: number) => {
          // Use the task number from the lease data, not the index
          if (lease && typeof lease === 'object' && lease.task !== undefined && lease.until !== undefined) {
            leasesData[lease.task] = lease.until;
          } else {
            // Fallback to index if no task field
            leasesData[index] = lease;
          }
        });
      } else if (leasesJson && typeof leasesJson === 'object') {
        // If it's an object, treat it as a single lease or mapping  
        if (Object.keys(leasesJson).length > 0) {
          console.log(`Found lease data with ${Object.keys(leasesJson).length} entries`);
          Object.assign(leasesData, leasesJson);
        } else {
          console.log("Found 0 lease entries");
        }
      } else {
        console.log("Found 0 lease entries");
      }
      
      return leasesData;
    }
  } catch (error) {
    console.error("Failed to get leases data:", error);
    return {};
  }
}

/**
 * Extract task assignments from workplan schedule data
 */
function extractWorkplanTaskAssignments(scheduleEntries: Array<{ timeslice: number; schedule: any }>): (number | string)[] {
  const assignments: (number | string)[] = [];
  
  for (const entry of scheduleEntries) {
    const schedule = entry.schedule;
    if (Array.isArray(schedule)) {
      for (const item of schedule) {
        if (item && item.assignment) {
          if (item.assignment.task !== undefined) {
            assignments.push(item.assignment.task);
          } else if (item.assignment.pool !== undefined) {
            assignments.push("Pool");
          } else if (item.assignment.idle !== undefined) {
            assignments.push("Idle");
          }
        }
      }
    }
  }
  
  return assignments;
}

/**
 * Find tasks that have multiple cores assigned in workplan
 */
function findWorkplanTasksWithMultipleCores(workplanData: WorkplanData): TaskCoresMapping {
  const taskCoresMapping: TaskCoresMapping = {};
  
  // Build task -> cores mapping (only for numeric task IDs, skip pools and idle)
  for (const [coreId, entries] of Object.entries(workplanData)) {
    const assignments = extractWorkplanTaskAssignments(entries);
    for (const assignment of assignments) {
      if (typeof assignment === 'number') {
        if (!taskCoresMapping[assignment]) {
          taskCoresMapping[assignment] = [];
        }
        taskCoresMapping[assignment].push(parseInt(coreId));
      }
    }
  }
  
  // Filter to only tasks with multiple cores
  const duplicateTasks: TaskCoresMapping = {};
  for (const [taskId, cores] of Object.entries(taskCoresMapping)) {
    if (cores.length > 1) {
      duplicateTasks[parseInt(taskId)] = cores;
    }
  }
  
  return duplicateTasks;
}

/**
 * Display workplan results
 */
function displayWorkplanResults(workplanData: WorkplanData) {
  console.log("\n" + "=".repeat(80));
  console.log("CORETIME WORKPLAN ASSIGNMENT MAPPING");
  console.log("=".repeat(80));
  
  const sortedCores = Object.entries(workplanData)
    .sort(([a], [b]) => parseInt(a) - parseInt(b));
  
  if (sortedCores.length === 0) {
    console.log("No workplan data found");
    return;
  }
  
  for (const [coreId, entries] of sortedCores) {
    const hash = calculateCoreIdHash(parseInt(coreId));
    const assignments = extractWorkplanTaskAssignments(entries);
    const assignmentDisplay = assignments.length > 0 ? `[${assignments.join(', ')}]` : "No tasks assigned";
    console.log(`Core ${coreId.padStart(3)}: ${hash} - ${assignmentDisplay}`);
  }
  
  console.log("\n" + "=".repeat(80));
  console.log("WORKPLAN TASKS WITH MULTIPLE CORES ASSIGNED");
  console.log("=".repeat(80));
  
  const duplicateTasks = findWorkplanTasksWithMultipleCores(workplanData);
  
  if (Object.keys(duplicateTasks).length === 0) {
    console.log("✅ No tasks are assigned to multiple cores in workplan");
  } else {
    console.log("⚠️  Found tasks assigned to multiple cores in workplan:");
    const sortedTasks = Object.entries(duplicateTasks)
      .sort(([a], [b]) => parseInt(a) - parseInt(b));
    
    for (const [taskId, cores] of sortedTasks) {
      console.log(`Task ${taskId}: assigned to cores [${cores.join(', ')}]`);
    }
  }
}

/**
 * Display results
 */
function displayResults(coreTaskMapping: CoreTaskMapping) {
  console.log("\n" + "=".repeat(80));
  console.log("CORE TO TASK ASSIGNMENT MAPPING");
  console.log("=".repeat(80));
  
  const sortedCores = Object.entries(coreTaskMapping)
    .sort(([a], [b]) => parseInt(a) - parseInt(b));
  
  for (const [coreId, assignments] of sortedCores) {
    const hash = calculateCoreIdHash(parseInt(coreId));
    const assignmentDisplay = Array.isArray(assignments) ? `[${assignments.join(', ')}]` : assignments;
    console.log(`Core ${coreId.padStart(3)}: ${hash} - ${assignmentDisplay}`);
  }
  
  console.log("\n" + "=".repeat(80));
  console.log("TASKS WITH MULTIPLE CORES ASSIGNED");
  console.log("=".repeat(80));
  
  const duplicateTasks = findTasksWithMultipleCores(coreTaskMapping);
  
  if (Object.keys(duplicateTasks).length === 0) {
    console.log("✅ No tasks are assigned to multiple cores");
  } else {
    console.log("⚠️  Found tasks assigned to multiple cores:");
    const sortedTasks = Object.entries(duplicateTasks)
      .sort(([a], [b]) => parseInt(a) - parseInt(b));
    
    for (const [taskId, cores] of sortedTasks) {
      console.log(`Task ${taskId}: assigned to cores [${cores.join(', ')}]`);
    }
  }
}

/**
 * Display leases results
 */
function displayLeasesResults(leasesData: LeaseData) {
  console.log("\n" + "=".repeat(80));
  console.log("BROKER LEASES");
  console.log("=".repeat(80));
  
  const sortedLeases = Object.entries(leasesData)
    .sort(([a], [b]) => parseInt(a) - parseInt(b));
  
  console.log(`Total leases: ${sortedLeases.length}`);
  
  if (sortedLeases.length === 0) {
    console.log("No leases found");
    return;
  }
  
  console.log("\nLeases by Task ID:");
  for (const [taskId, untilBlock] of sortedLeases) {
    console.log(`Task ${taskId.padStart(4)}: ${untilBlock}`);
  }
}

/**
 * Step 1: Get all CoreDescriptors entries and compare SCALE encoding with state.getStorage
 */
async function verifyCoreDescriptorsEncoding(api: ApiPromise): Promise<void> {
  console.log("\n" + "=".repeat(80));
  console.log("STEP 1: VERIFYING CORE DESCRIPTORS SCALE ENCODING");
  console.log("=".repeat(80));
  
  try {
    // Get CoreDescriptors entries (this returns the full storage data)
    const coreDescriptorsEntries = await api.query.coretimeAssignmentProvider.coreDescriptors.entries();
    console.log(`Retrieved ${coreDescriptorsEntries.length} CoreDescriptor entries`);
    
    // Get the storage data using state.getStorage RPC
    const storageData = await api.rpc.state.getStorage(CORE_DESCRIPTORS_STATE_KEY);
    console.log(`Retrieved storage data from state key`);
    
    // Debug: Check what we get from storage
    const storageHex = storageData ? storageData.toHex() : 'null';
    console.log(`Storage data from RPC: ${storageHex}`);
    console.log(`Storage data length: ${storageHex !== 'null' ? (storageHex.length - 2) / 2 : 0} bytes`);
    
    // If storage is empty, try to understand why
    if (!storageData || storageHex === '0x') {
      console.log("⚠️  Storage key returns empty data. This might be expected behavior.");
      console.log("The provided storage key might be for a different storage structure.");
      
      // The key might be for individual entries, not the full map
      // Let's check if we can decode it manually
      console.log("Since the RPC returns empty, let's work with our entries data instead.");
    }
    
    // Extract the raw data in the order received (which should be correct)
    const sortedData: any[] = [];
    for (const [key, value] of coreDescriptorsEntries) {
      sortedData.push(value);
    }
    
    console.log(`Processed ${sortedData.length} core descriptors in order`);
    
    // Try different SCALE encoding approaches
    if (sortedData.length > 0) {
      console.log(`\nTrying different SCALE encoding approaches for ${sortedData.length} entries:`);
      
      // Approach 1: Vec<CoreDescriptor> with proper typing
      try {
        const vecType = api.createType('Vec<Codec>', sortedData);
        const approach1 = vecType.toHex();
        console.log(`Approach 1 - Vec encoding: ${approach1.slice(0, 100)}...`);
        console.log(`Approach 1 matches: ${approach1 === storageHex}`);
      } catch (error) {
        console.log(`Approach 1 failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      
      // Approach 2: Manual compact length + data
      try {
        const vecLength = api.createType('Compact<u32>', sortedData.length);
        const approach2 = vecLength.toHex() + sortedData.map(d => d.toHex().slice(2)).join('');
        console.log(`Approach 2 - Manual encoding: ${approach2.slice(0, 100)}...`);
        console.log(`Approach 2 matches: ${approach2 === storageHex}`);
      } catch (error) {
        console.log(`Approach 2 failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      
      // Approach 3: Try to reconstruct what the storage key should be
      console.log(`\nAnalysis of storage structure:`);
      console.log(`- We have ${sortedData.length} CoreDescriptor entries`);
      console.log(`- Each entry is indexed by core ID (0-${sortedData.length - 1})`);
      console.log(`- The provided storage key might be for a different purpose`);
      
      // Debug first few entries
      console.log(`\nFirst 3 core descriptors (hex preview):`);
      for (let i = 0; i < Math.min(3, sortedData.length); i++) {
        const hex = sortedData[i].toHex();
        console.log(`Core ${i}: ${hex.slice(0, 66)}... (${(hex.length - 2) / 2} bytes)`);
      }
      
      // Summary for the user
      console.log(`\n📋 Summary:`);
      if (storageHex === '0x') {
        console.log(`✅ Successfully retrieved ${sortedData.length} CoreDescriptor entries from storage`);
        console.log(`⚠️  The provided storage key returns empty - this might be normal`);
        console.log(`💡 The storage key might be for a parent structure or specific entry`);
        console.log(`🔧 SCALE encoding verification requires understanding the exact storage layout`);
      }
    } else {
      console.log("❌ No CoreDescriptor data found to encode");
    }
    
  } catch (error) {
    console.error("Failed to verify CoreDescriptors encoding:", error);
  }
}

async function main(): Promise<void> {
  let relayApi: ApiPromise | null = null;
  let coretimeApi: ApiPromise | null = null;
  
  try {
    console.log("🚀 POLKADOT CORE DETECTOR");
    console.log("📡 Connecting to Paseo relay chain...");
    
    // Create API instance for relay chain
    const relayProvider = new WsProvider(RELAY_URL);
    relayApi = await ApiPromise.create({ 
      provider: relayProvider,
      noInitWarn: true
    });
    
    console.log("✅ Connected to relay chain! Starting core analysis...\n");
    
    // Get core-to-task mapping from relay chain
    const coreTaskMapping = await getCoreTaskMapping(relayApi);
    
    // Display relay chain results
    displayResults(coreTaskMapping);
    
    // Connect to coretime parachain
    console.log("\n📡 Connecting to Coretime parachain...");
    const coretimeProvider = new WsProvider(CORETIME_URL);
    coretimeApi = await ApiPromise.create({ 
      provider: coretimeProvider,
      noInitWarn: true
    });
    
    console.log("✅ Connected to coretime parachain!");
    
    // Get workplan data from coretime parachain
    const workplanData = await getWorkplanData(coretimeApi);
    
    // Display workplan results
    displayWorkplanResults(workplanData);
    
    // Get leases data from coretime parachain
    const leasesData = await getLeasesData(coretimeApi);
    
    // Display leases results
    displayLeasesResults(leasesData);
    
    // SCALE encoding operations
    console.log("\n" + "=".repeat(80));
    console.log("CORE DESCRIPTORS SCALE ENCODING OPERATIONS");
    console.log("=".repeat(80));
    
    // Step 1: Verify SCALE encoding
    await verifyCoreDescriptorsEncoding(relayApi);
    
  } catch (error) {
    console.error("❌ Error:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  } finally {
    // Clean up connections
    if (relayApi) {
      try {
        await relayApi.disconnect();
        console.log("\n🔄 Relay chain connection closed");
      } catch (cleanupError) {
        console.warn("Error during relay cleanup:", cleanupError);
      }
    }
    
    if (coretimeApi) {
      try {
        await coretimeApi.disconnect();
        console.log("🔄 Coretime parachain connection closed");
      } catch (cleanupError) {
        console.warn("Error during coretime cleanup:", cleanupError);
      }
    }
  }
}

// Run the main function
main().catch(console.error);
