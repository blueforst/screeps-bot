import { shelterRemoteMiningCivilian } from "@/roles/remoteMiningCivilian";
import { remoteCivilianMustReturn } from "@/runtime/remoteMiningMissionPolicy";
import { getCreepConfigService, getTickContextService } from "@/runtime/runtimeServices";
import { createHarvesterRole } from "@/roles/harvester";
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { measureCreepIntent } from "@/runtime/cpuPhaseProfiler";
import { type RoleFactory, type RoleLifecycle } from "@/types/system";
import { shouldPauseEnergyExtraction, shouldPauseRemoteEnergyExtraction } from "@/runtime/energyInflowGuard";
import { canUseColonizationTransit, readColonizationSupportPolicy } from "@/runtime/colonizationSupport";

function hasActiveCarryPart(creep: Creep): boolean {
  return creep.body.some((part) => part.type === CARRY && part.hits > 0);
}

function findUnderfootSourceContainer(creep: Creep): StructureContainer | null {
  if (typeof creep.room?.find === "function") {
    const ctx = getTickContextService().getRoomContext?.(creep.room);
    if (ctx) {
      const { x, y } = creep.pos;
      for (const container of ctx.getContainers()) {
        if (container.pos.x === x && container.pos.y === y) {
          return container;
        }
      }
      return null;
    }
  }
  const structures = creep.pos.lookFor(LOOK_STRUCTURES);
  for (const structure of structures) {
    if (structure.structureType === STRUCTURE_CONTAINER) {
      return structure as StructureContainer;
    }
  }
  return null;
}

function tryRemoteHarvesterContainerMaintenance(
  creep: Creep,
  source: Source,
  container: StructureContainer | null,
): boolean {
  const configName = creep.memory?.configName;
  if (!configName?.includes(":remoteMine:") || !hasActiveCarryPart(creep)) {
    return false;
  }
  const carriedEnergy = creep.store?.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
  if (carriedEnergy <= 0) {
    return false;
  }

  if (container && typeof creep.repair === "function") {
    const needsRepair =
      container.hits <= container.hitsMax - 2000 ||
      (source.energy === 0 && container.hits < container.hitsMax);
    if (needsRepair) {
      measureCreepIntent(() => creep.repair(container));
      return true;
    }
    return false;
  }

  if (!container && typeof creep.build === "function") {
    const sites = creep.pos.lookFor(LOOK_CONSTRUCTION_SITES) as ConstructionSite[];
    const containerSite = sites.find(site => site.my && site.structureType === STRUCTURE_CONTAINER);
    if (containerSite) {
      measureCreepIntent(() => creep.build(containerSite));
      return true;
    }
  }

  return false;
}

function shouldSkipFullContainerHarvestIntent(creep: Creep, source: Source): boolean {
  const configName = creep.memory?.configName;
  if (
    configName?.includes(":remoteMine:") &&
    shouldPauseRemoteEnergyExtraction(configName.split(":")[0])
  ) {
    return true;
  }
  const container = findUnderfootSourceContainer(creep);
  if (tryRemoteHarvesterContainerMaintenance(creep, source, container)) {
    return true;
  }
  if (!container || container.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
    return false;
  }
  if (hasActiveCarryPart(creep)) {
    const carryFull = (creep.store?.getFreeCapacity(RESOURCE_ENERGY) ?? 1) <= 0;
    const containerHealthy = container.hits >= container.hitsMax;
    return carryFull && containerHealthy;
  }
  return true;
}

export const colonizerHarvesterRole: RoleFactory = (targetRoom?: string, sourceId?: string, encodedRouteRooms?: string) => {
  const baseRole = createHarvesterRole(sourceId, {
    shouldSkipHarvestIntent: shouldSkipFullContainerHarvestIntent,
    harvestInRangeWhileWorkPosOccupied: creep => {
      const [, kind, supportedRoom, role] = (creep.memory.configName ?? "").split(":");
      return kind === "colonizationSupport" && role === "harvester" && supportedRoom === targetRoom;
    },
  });

  const role: RoleLifecycle = {
    source: (creep): boolean => {
      if (shelterRemoteMiningCivilian(creep, targetRoom)) return false;
      const configName = creep.memory.configName;
      const [home, kind, supportedRoom, roleName] = (configName ?? "").split(":");
      const recycleRoom = creep.memory._colonizationRetiring;
      if (recycleRoom) {
        const service = getTickContextService();
        const spawn = service.getSpawnsByRoom(recycleRoom)[0] ?? service.getSpawnsByRoom(home)[0];
        if (spawn) {
          if (creep.room.name !== spawn.room.name) moveToTargetRoom(creep, spawn.room.name,
            spawn.room.name === targetRoom ? encodedRouteRooms : encodedRouteRooms?.split("|").reverse().join("|"),
            { plainCost: 2, swampCost: 10, canMoveStep: (pos: RoomPosition) =>
              !targetRoom || !readColonizationSupportPolicy(targetRoom)?.allowedTransitRooms?.includes(pos.roomName) ||
              canUseColonizationTransit(home, targetRoom, pos.roomName) });
          else if (spawn.recycleCreep(creep) === ERR_NOT_IN_RANGE) moveToTarget(creep, spawn, 1);
        }
        return false;
      }
      const persistentSupport = kind === "colonizationSupport" && roleName === "harvester" && supportedRoom === targetRoom;
      if (persistentSupport) {
        const supportPolicy = targetRoom ? readColonizationSupportPolicy(targetRoom) : undefined;
        const supportController = targetRoom ? Game.rooms[targetRoom]?.controller : undefined;
        const supportActive = supportPolicy?.sourceRoom === home && (!supportController || supportController.my && supportController.level < 6);
        if (!supportActive && getCreepConfigService().get(configName!)?.roomName !== home) {
          if (creep.room.name !== home) {
            moveToTargetRoom(creep, home, encodedRouteRooms?.split("|").reverse().join("|"), { plainCost: 2, swampCost: 10 });
          } else {
            const spawn = getTickContextService().getSpawnsByRoom(home)[0];
            if (spawn && spawn.recycleCreep(creep) === ERR_NOT_IN_RANGE) moveToTarget(creep, spawn, 1);
          }
          return false;
        }
      }
      if (targetRoom && creep.room.name !== targetRoom) {
        moveToTargetRoom(creep, targetRoom, encodedRouteRooms, { plainCost: 2, swampCost: 10,
          ...(persistentSupport ? { canMoveStep: (pos: RoomPosition) =>
            !readColonizationSupportPolicy(targetRoom)?.allowedTransitRooms?.includes(pos.roomName) ||
            canUseColonizationTransit(home, targetRoom, pos.roomName) } : {}),
        });
        return false;
      }

      return baseRole.source ? baseRole.source(creep) : false;
    },
    target: (): boolean => false,
  };

  // 外矿常态站桩采矿快路径：与 miner 一致，站稳脚下容器后连续最多 5 tick 跳过重复寻位与字符串解析；
  // 遇撤离、满箱、容器需修、源枯竭或母房满仓时立即返回 false 退出快路径，回退完整逻辑。
  role.step = (creep, stage) => {
    if (stage === "target") return { kind: role.target(creep) ? "transition" : "continue" };
    if (role.source!(creep)) return { kind: "transition" };
    if (!targetRoom || !sourceId || creep.room.name !== targetRoom || creep.memory._colonizationRetiring) {
      return { kind: "continue" };
    }
    const configName = creep.memory.configName;
    if (!configName) return { kind: "continue" };
    const [home, kind, target] = configName.split(":");
    if (kind !== "remoteMine" || target !== targetRoom) return { kind: "continue" };
    const task = Memory.data?.remoteMining?.[targetRoom];
    if (!task || task.sourceRoom !== home || remoteCivilianMustReturn(task)) return { kind: "continue" };
    const plannedPos = task.containerPositions?.[sourceId];
    if (!plannedPos || plannedPos.roomName !== targetRoom || creep.pos.x !== plannedPos.x || creep.pos.y !== plannedPos.y) {
      return { kind: "continue" };
    }
    const container = findUnderfootSourceContainer(creep);
    if (!container?.id) return { kind: "continue" };
    const containerId = container.id;
    const hasCarry = hasActiveCarryPart(creep);
    return {
      kind: "continue",
      sticky: {
        until: Game.time + 5,
        run: (current) => {
          if (current.spawning || current.memory._colonizationRetiring || current.room.name !== targetRoom) return false;
          if (typeof current.getActiveBodyparts === "function" && current.getActiveBodyparts(WORK) <= 0) return false;
          const liveTask = Memory.data?.remoteMining?.[targetRoom];
          if (!liveTask || liveTask.sourceRoom !== home || remoteCivilianMustReturn(liveTask)) return false;
          const source = Game.getObjectById(sourceId as Id<Source>);
          if (!source || source.energy <= 0 || !current.pos.inRangeTo(source.pos, 1)) return false;
          const liveContainer = Game.getObjectById(containerId);
          if (!liveContainer || liveContainer.pos.x !== current.pos.x || liveContainer.pos.y !== current.pos.y) return false;
          if (liveContainer.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return false;
          if (hasCarry && liveContainer.hits <= liveContainer.hitsMax - 2000 && (current.store?.getUsedCapacity(RESOURCE_ENERGY) ?? 0) > 0) {
            return false;
          }
          if (shouldPauseEnergyExtraction(current.room.name) || shouldPauseRemoteEnergyExtraction(home)) return false;
          return measureCreepIntent(() => current.harvest(source)) === OK;
        },
      },
    };
  };

  return role;
};
