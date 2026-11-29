(() => {
  // agent/runtime/resources.js
  var Resources = class {
    #cleanup = [];
    #closed = false;
    #closing = null;
    own(dispose) {
      if (this.#closed) throw new Error("Session is closed");
      this.#cleanup.push(dispose);
      return dispose;
    }
    attach(address, callbacks) {
      if (this.#closed) throw new Error("Session is closed");
      const owner = this;
      const guarded = Object.fromEntries(
        Object.entries(callbacks).map(([phase, callback]) => [
          phase,
          function(...args) {
            if (!owner.#closed) return callback.apply(this, args);
          }
        ])
      );
      const listener = Interceptor.attach(address, guarded);
      try {
        this.own(() => listener.detach());
      } catch (error) {
        listener.detach();
        throw error;
      }
      return listener;
    }
    interval(callback, milliseconds) {
      if (this.#closed) throw new Error("Session is closed");
      const id = setInterval(callback, milliseconds);
      this.own(() => clearInterval(id));
      return id;
    }
    close() {
      if (this.#closing) return this.#closing;
      this.#closed = true;
      let finish;
      this.#closing = new Promise((resolve) => {
        finish = resolve;
      });
      const errors = [];
      const pending = [];
      const cleanup = this.#cleanup;
      this.#cleanup = [];
      for (const dispose of cleanup.reverse()) {
        try {
          const result = dispose();
          if (result !== this.#closing)
            pending.push(Promise.resolve(result).catch((error) => errors.push(error)));
        } catch (error) {
          errors.push(error);
        }
      }
      Promise.all(pending).then(() => finish(errors));
      return this.#closing;
    }
  };

  // agent/runtime/controller.js
  var Controller = class {
    #features;
    #open;
    #session = null;
    #pending = null;
    #startingResources = null;
    #closing = null;
    #generation = 0;
    #enabled = /* @__PURE__ */ new Set();
    #instances = /* @__PURE__ */ new Map();
    #options = /* @__PURE__ */ new Map();
    #retiring = /* @__PURE__ */ new Set();
    #deactivating = /* @__PURE__ */ new Map();
    constructor(features2, open) {
      this.#features = features2;
      this.#open = open;
    }
    #definition(name) {
      if (!Object.hasOwn(this.#features, name)) throw new Error(`Unknown feature: ${name}`);
      return this.#features[name];
    }
    status() {
      return {
        started: this.#session !== null,
        features: Object.keys(this.#features),
        enabled: [...this.#enabled],
        active: [...this.#instances.keys()]
      };
    }
    configure(name, patch) {
      const definition = this.#definition(name);
      const options = definition.options(patch, this.#options.get(name));
      this.#instances.get(name)?.configure?.(options);
      this.#options.set(name, options);
      return options;
    }
    inspect(callback, fallback) {
      return this.#session ? callback(this.#session.context) : fallback;
    }
    #retire(name, resources) {
      const cleanup = resources.close();
      this.#retiring.add(cleanup);
      this.#deactivating.set(name, cleanup);
      cleanup.then(() => {
        this.#retiring.delete(cleanup);
        if (this.#deactivating.get(name) === cleanup) this.#deactivating.delete(name);
      });
      return cleanup;
    }
    #activate(name) {
      const resources = new Resources();
      try {
        const definition = this.#definition(name);
        const options = this.#options.get(name) ?? definition.options({});
        const instance = definition.create(this.#session.context, resources, options);
        this.#instances.set(name, { ...instance, resources });
      } catch (error) {
        const cleanup = this.#retire(name, resources);
        cleanup.then((errors) => {
          if (errors.length)
            this.#session?.context.log?.failure(
              3,
              `cleanup ${name}`,
              new AggregateError(errors, "Feature cleanup failed")
            );
        });
        throw error;
      }
    }
    async toggle(name, enabled) {
      this.#definition(name);
      if (typeof enabled !== "boolean") throw new TypeError("enabled must be a boolean");
      const generation = this.#generation;
      if (this.#closing) await this.#closing;
      if (this.#deactivating.has(name)) await this.#deactivating.get(name);
      if (generation !== this.#generation) return this.#enabled.has(name);
      if (this.#enabled.has(name) === enabled) {
        if (enabled && this.#session && !this.#instances.has(name)) this.#activate(name);
        return enabled;
      }
      if (enabled) {
        if (this.#session) this.#activate(name);
        this.#enabled.add(name);
      } else {
        const instance = this.#instances.get(name);
        this.#instances.delete(name);
        this.#enabled.delete(name);
        let errors = [];
        if (instance) {
          errors = await this.#retire(name, instance.resources);
        }
        if (errors.length) throw new AggregateError(errors, `Could not fully disable ${name}`);
      }
      return enabled;
    }
    start() {
      if (this.#closing) return this.#closing.then(() => this.start());
      if (this.#session) return Promise.resolve(true);
      if (this.#pending) return this.#pending;
      const generation = this.#generation;
      const resources = new Resources();
      this.#startingResources = resources;
      const pending = Promise.resolve().then(() => this.#open(resources)).then((context) => {
        if (generation !== this.#generation) throw new Error("Start cancelled");
        this.#session = { context, resources };
        this.#startingResources = null;
        for (const name of this.#enabled) {
          try {
            this.#activate(name);
          } catch (error) {
            context.log?.failure(2, `setup ${name}`, error);
          }
        }
        return true;
      }).catch(async (error) => {
        for (const instance of this.#instances.values()) await instance.resources.close();
        this.#instances.clear();
        this.#session = null;
        await resources.close();
        throw error;
      }).finally(() => {
        if (this.#pending === pending) this.#pending = null;
        if (this.#startingResources === resources) this.#startingResources = null;
      });
      this.#pending = pending;
      return pending;
    }
    stop() {
      if (this.#closing) return this.#closing;
      this.#generation++;
      const errors = [];
      const cleanup = [
        ...this.#retiring,
        ...[...this.#instances.values()].map((instance) => instance.resources.close())
      ];
      if (this.#startingResources) cleanup.push(this.#startingResources.close());
      this.#instances.clear();
      this.#enabled.clear();
      const session = this.#session;
      this.#session = null;
      const pending = this.#pending;
      this.#closing = Promise.all(cleanup).then(async (results) => {
        if (session) results.push(await session.resources.close());
        for (const result of results) errors.push(...result);
        if (pending) await pending.catch(() => {
        });
        if (errors.length) throw new AggregateError(errors, "Agent cleanup failed");
        return true;
      }).finally(() => {
        this.#closing = null;
      });
      return this.#closing;
    }
  };

  // agent/runtime/log.js
  function createLogger(emit = (message) => send(message), clock = Date.now) {
    let debug = false, timer = null, pending = [];
    const deadlines = /* @__PURE__ */ new Map();
    function deliver(message) {
      try {
        emit(message);
      } catch {
      }
    }
    function flush() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!pending.length) return;
      const entries = pending;
      pending = [];
      deliver({ type: "LOG_BATCH", entries });
    }
    function entry(level, message, data) {
      if (!debug) return;
      pending.push({
        lvl: level,
        msg: String(message ?? ""),
        ...data === void 0 ? {} : { data }
      });
      if (pending.length >= 32) flush();
      else if (timer === null) timer = setTimeout(flush, 100);
    }
    function failure(code, context, cause) {
      deliver({ type: "ERROR", code, text: `${context}: ${cause?.message ?? cause}` });
    }
    function error(context, cause) {
      const now = clock();
      if (now < (deadlines.get(context) ?? 0)) return;
      deadlines.set(context, now + 2e3);
      failure(3, context, cause);
    }
    return {
      failure,
      error,
      flush,
      reset() {
        deadlines.clear();
      },
      setDebug(value) {
        debug = !!value;
        if (debug) entry("debug", "agent logging enabled");
        else {
          flush();
          deadlines.clear();
        }
      },
      info(message, data) {
        entry("info", message, data);
      },
      warn(message, data) {
        entry("warn", message, data);
      },
      guard(context, callback) {
        return function(...args) {
          try {
            return callback.apply(this, args);
          } catch (cause) {
            error(context, cause);
          }
        };
      }
    };
  }

  // agent/runtime/api.js
  function createApi(controller2, features2, log2) {
    const api = {
      ping: () => true,
      async start() {
        try {
          return await controller2.start();
        } catch (error) {
          log2.failure(1, "agent start", error);
          throw error;
        }
      },
      async stop() {
        try {
          return await controller2.stop();
        } finally {
          log2.flush();
        }
      },
      async prepareUnload() {
        try {
          await api.stop();
        } catch (error) {
          log2.failure(3, "agent unload", error);
        }
      },
      status: () => ({ apiVersion: 1, ...controller2.status() }),
      async togglefeature(name, value) {
        if (!Object.hasOwn(features2, name)) return;
        try {
          const enabled = await controller2.toggle(name, !!value);
          log2.info("toggle " + name, { enabled });
        } catch (error) {
          log2.failure(value ? 2 : 3, `${value ? "setup" : "cleanup"} ${name}`, error);
        }
      },
      configure(name, patch) {
        const result = controller2.configure(name, patch);
        log2.info(name + " options", result);
        return result;
      },
      async getserverip() {
        if (!controller2.status().started) return "Not connected";
        await api.togglefeature("ipgrabber", true);
        return controller2.inspect((context) => context.serverIP || "Not connected", "Not connected");
      },
      listgradients() {
        try {
          return controller2.inspect((context) => features2.gradient.query(context), []);
        } catch (error) {
          log2.error("gradient catalogue", error);
          return [];
        }
      },
      setdebug(value) {
        log2.setDebug(!!value);
      }
    };
    for (const name of Object.keys(features2))
      api[`set${name}opts`] = (patch) => {
        api.configure(name, patch);
      };
    return api;
  }

  // agent/native/layout.js
  var offsets = Object.freeze({
    LogicBattleModeClient_update: 12720732,
    BattleMode_getInstance: 10204648,
    LogicGameObjectClient_getX: 11920460,
    LogicGameObjectClient_getY: 11920468,
    LogicGameObjectClient_getZ: 11920476,
    LogicBattleModeClient_getOwnCharacter: 12728752,
    BattleScreen_activateSkill: 8769160,
    StringCtor: 15300508,
    Gui_showFloaterTextAtDefaultPos: 8891228,
    LogicBattleModeClient_getOwnPlayerTeam: 12727816,
    LogicGameObjectClient_getGlobalID: 11920376,
    LogicGameObjectClient_getData: 11919660,
    LogicProjectileData_getRadius: 11514224,
    LogicProjectileData_getSpeed: 11514096,
    LogicProjectileData_getRendering: 11514564,
    LogicCharacterData_getCollisionRadius: 11222668,
    decoratedTextFieldSetPlayerName: 6074656,
    TextField_setText_ui: 6074656,
    TextField_setText: 13518576,
    handleJoystick: 6007712,
    ClientInput_constructor_int: 12476968,
    ClientInputManager_addInput: 8322096,
    LogicBattleModeClient_setClientPredictionMoveTo: 12729108,
    Sprite_Sprite: 13396068,
    TileMap_Width: 196,
    TileMap_Height: 200,
    TileMap_TilesArray: 32,
    TileTypeData_BlocksMovement: 86,
    TileTypeData_BlocksProjectiles: 87,
    LogicTileData__blocksProjectiles: 11671328,
    BattleMode_objectManagerPtr: 40,
    BattleMode_clientInputManager: 88,
    ObjectManager_objectsArray: 0,
    ObjectManager_count: 12,
    ObjectManager_ptrStride: 8,
    GameObj_team: 64,
    LogicGameObjectClient_ownerIndex: 60,
    GameObj_deadFlag: 208,
    CharData_speed: 452,
    CharData_brawlerId: 24,
    Projectile_isIndirect: 184,
    Projectile_angle: 468,
    LogicCharacterClientOwn_speedBuff: 508,
    LogicProjectileClient_ownerTeam: 64,
    LogicProjectileClient_dataName: 88,
    Joy_currentX: 148,
    Joy_currentY: 152,
    Joy_centerX: 156,
    Joy_centerY: 160,
    Joy_isDragging: 16,
    ScString_length: 4,
    ScString_data: 8,
    ScString_destruct: 15300236,
    ResourceManager__isResourceLoaded: 13131604,
    GameMain__update: 5046820,
    DecalManager__DecalManager: 5445820,
    LogicProjectileData__IsOwnTeamProjectile: 5447588,
    GameObjectManager__GameObjectManager: 5451664,
    Projectile_ctor: 5476852,
    Projectile__update: 5479428,
    RenderSystem__RenderSystem: 5490044,
    CombatHUD__toggleEditing: 5869476,
    BattleScreen__updateCameraParameters: 8745684,
    Character__updateHealthBar: 5919212,
    CombatHUD__setShootStickState: 5991932,
    CombatHUD__setMoveStickState: 5992108,
    GUI__getDefaultFloaterPos: 8767676,
    GUI__showFloaterTextAt: 6048740,
    GUI__showPopup: 6052152,
    GameButtonCtor: 6073036,
    DropGUIContainer__ctorFromExport: 5298716,
    DropGUIContainer_movieClip: 128,
    GameSliderComponent__GameSliderComponent: 6090264,
    GameSliderComponent__setValueBounds: 6092316,
    MapEditorModifierItem__MapEditorModifierItem: 7527720,
    MapEditorModifierPopup__MapEditorModifierPopup: 7531584,
    MapEditorModifierPopup__addModifierItem: 7534044,
    PopupBase__PopupBase: 7596944,
    MessageManager__receiveMessage: 8451172,
    BattleScreen__BattleScreen: 8729276,
    BattleScreen__stopWithStick: 8756144,
    BattleScreen__handleTouchReleased: 8763156,
    BattleScreen__update: 5883724,
    BattleScreen_spectateWidget: 1e3,
    BattleScreen_spectateTextField: 1016,
    BattleScreen__updateAutoshoot: 8789456,
    BattleScreen_getClosestTargetForAutoshoot: 8875696,
    BattleScreen__updateMovement: 8797052,
    BattleScreen__tryToActivateSkill: 8832160,
    BattleScreen__shouldShowAccessoryButton: 8842100,
    BattleScreen__calculateProjectilePath: 8860260,
    BattleScreen__joystickToWorld: 8878932,
    GameScreen__getLogicBattle: 8890956,
    MapEditorScreen__initRenderSystem: 8971728,
    MapEditorScreen__initItems: 8972084,
    MapEditorScreen__initCharacters: 8972288,
    GameSettings__isFixedJoystickEnabled: 10129828,
    BattleMode__enter: 10210980,
    BattleMode__addResourcesToLoad: 10211580,
    GameStateManager__getInstance: 10242104,
    GameStateManager__isState: 10245612,
    HomeMode__getInstance: 10254800,
    StringTable__getMovieClip: 10316436,
    MovieClipHelper__setTextAndScaleIfNecessary: 10494416,
    LogicTile__setData: 10820996,
    LogicTileMap__LogicTileMap: 5451964,
    LogicTileMap__isPlayerLineOfSightClear: 10841592,
    LogicTileMap__isPlayerLineOfSightClear1: 10841640,
    LogicDataTables__getOpenTileData: 11362848,
    LogicDataTables__getBaseTileData: 11362932,
    LogicDataTables__getSiegeBoltTileData: 11363016,
    LogicProjectileData__isBeam: 11514532,
    LogicCharacterData_getSpeed: 11222080,
    LogicProjectileData__getNumEarlyTicks: 11515272,
    LogicSkillData__getActiveTime: 11592524,
    LogicSkillData__getRechargeTime: 11593312,
    LogicSkillData__getMaxCharge: 11593328,
    LogicSkillData__getMsBetweenAttacks: 11593368,
    LogicSkillData__getCastingRange: 11592580,
    LogicTileData__blocksMovement: 11671320,
    LogicCharacterClient__getCarryableData: 11733896,
    LogicCharacterClient__getWeaponSkill: 11737592,
    LogicCharacterClient__canMoveAndUseThisSkillSimultaneously: 11737616,
    LogicCharacterClient__getLinkedCarryable: 11738428,
    LogicCharacterClient__getCurrentActiveOrCastingSkill: 11740732,
    LogicCharacterClient__getSkillAt: 11737456,
    LogicCharacterClient_hyperActive: 798,
    LogicCharacterClient_body: 1e3,
    LogicSkillClient__getData: 12037452,
    LogicSkillClient__canActivate: 12037836,
    LogicSkillData__getBehaviour: 11594620,
    LogicSkillData__getLinkedSkill: 11594636,
    LogicSkillData_kind: 428,
    SkillCommandTypeTable: 1591072,
    ClientInput_skillData: 64,
    LogicCharacterClientOwn__clientPredictionPauseMovementForSkillCasting: 11749104,
    LogicCharacterClientOwn__clientPredictionUpdateAttackDirection: 11749208,
    LogicGameObjectManagerClient__LogicGameObjectManagerClient: 11921292,
    LogicGameObjectManagerClient__getGameObjects: 11922344,
    LogicGameObjectManagerClient__findGameObject: 11934884,
    LogicGameObjectServer__getData: 11971756,
    LogicProjectileServer__shootProjectile: 12028568,
    LogicProjectileServer__runEarlyTicks: 12032600,
    GlobalID__getInstanceID: 12270956,
    LogicPlayerMap__save: 12307676,
    LogicPlayerMapUtil__tileDataToTileCode: 12323568,
    AnalyticEvent__AnalyticEvent: 12427732,
    AnalyticEvent__setString: 12427972,
    LogicBattleModeClient__LogicBattleModeClient: 12718576,
    LogicBattleModeClient__setRandomSeed: 12719092,
    LogicBattleModeClient__setPlayerAvatar: 12720492,
    LogicBattleModeClient__getOwnPlayerIndex: 12727808,
    LogicBattleModeClient__getTileMap: 12728624,
    SetClientPrediction: 12729108,
    ScrollArea__scrollTo: 13084836,
    StringTable_getMovieClip: 13132148,
    DisplayObject__setXY: 13300400,
    DisplayObject__removeFromParent: 13301260,
    MovieClip__getTextFieldByName: 13328148,
    Sprite__addChild: 13396608,
    Sprite__addChildAt: 13396616,
    Sprite__removeChild: 13397348,
    ScrollArea__updateBounds: 13539380,
    ScrollArea__addContent: 7168544,
    ScrollArea__removeAllContent: 13540064,
    CSVRow__getIntegerValueAt: 13595580,
    CSVRow__getName: 13595468,
    CSVRow__getValueAt: 13595596,
    CSVRow__getBooleanValueAt: 13595564,
    CSVTable__getColumnIndexByName: 13597644,
    LogicJSONObject__put: 13137692,
    LogicRandom__setIteratedRandomSeed: 13637604,
    LogicCompressedString__LogicCompressedString: 13719920,
    LogicLongToCodeConverterUtil__LogicLongToCodeConverterUtil: 13827152,
    LogicLongToCodeConverterUtil__convert: 13725900,
    LogicLongToCodeConverterUtil__toCode: 8674692,
    ResourceListener__addFile: 13846968,
    String__format: 15311728,
    FramerateManager__setSegment: 15350876,
    FramerateManager__setLimit: 15352160,
    FramerateManager_targetFps: 19855912,
    Application__copyString: 15752096,
    HeroData_namePtr: 72,
    BattleScreen_aimX: 3964,
    BattleScreen_aimY: 3968,
    BattleScreen_aimTargetId: 3812,
    BattleScreen_fireWrapperFn: 8769692,
    ClientInput_x: 12,
    ClientInput_y: 16,
    Message_port: 144,
    Message_ipPtr: 152,
    SockAddr_portHi: 2,
    SockAddr_portLo: 3,
    SockAddr_addr0: 4,
    SockAddr_addr1: 5,
    SockAddr_addr2: 6,
    SockAddr_addr3: 7,
    Stage_addChild: 13420988,
    Stage_spriteContainer: 168,
    Sprite_childCount: 78,
    Sprite_childArray: 80,
    GameButton_setText: 6074656,
    nativeCopyToClipboard: 15339520,
    BattleScreen_screenWidth: 2276,
    BattleScreen_screenHeight: 2280,
    BattleScreen_viewMatrix: 2120,
    BattleScreen_cameraMode: 2316,
    ResourceManager__getCSV: 13139292,
    VTABLE_PROJECTILE_DATA: 18907296,
    StageInstanceGlobalPtr: 19872960,
    MovieClip__gotoAndStopFrameIndex: 13324400,
    MovieClip_gotoAndStop: 13324400,
    BattleMode_hashEnabled: 112,
    BattleMode_hashKey: 96,
    ClientInput_typeConstantTable: 2066204,
    ClientInput_hashInnerMask: 1585040,
    ClientInput_hashOuterMask: 1589168,
    BattleScreen_autoFireBtnHeld: 3913,
    BattleScreen_attackJoyHeld: 3914,
    BattleScreen_ultiJoyHeld: 3915,
    BattleScreen_movePending: 3919,
    LogicCharacterClient__isImmuneOrUntargetable: 11740276,
    operator_new: 18503520,
    TeamChatMessage_messageOffset: 144,
    TeamChatMessage__ctor: 12399612,
    TeamSetMemberReadyMessage_stateOffset: 144,
    TeamSetMemberReadyMessage__ctor: 12413776,
    MessageManager_instance: 19852672,
    MessageManager__sendMessage: 8450940,
    StartSpectateMessage__ctor: 12614388,
    HashTagCodeGenerator__ctor: 13003256,
    HashTagCodeGenerator__toId: 13721472,
    Gui_getInstance: 5674712,
    PiranhaMessage_ctor: 13638644,
    LogicSkillData__getProjectileData: 11593196,
    Name_setupDecorated: 6035012,
    Name_applyDecoration: 6035116,
    LogicDataTables_tableArray: 19860136,
    LogicDataTable_findByName: 48,
    GRADIENT_TABLE_INDEX: 46,
    VTABLE_GRADIENT_DATA: 18901040,
    VTABLE_DECORATED_TEXT_FIELD: 18554440,
    VTABLE_TEXT_FIELD: 18975784,
    DisplayObject_parent: 56,
    DisplayObject_isMovieClipSlot: 128,
    DecoratedTextField_marker: 68,
    DecoratedTextField_text: 224,
    DecoratedTextField_gradient: 616,
    AllianceManager__startSpectate: 8678652,
    AllianceManager_instance: 19853840,
    ClientInputMessage_sendMovement: 5843744,
    CombatHUD__update: 5910972,
    CombatHUD__sendPinCommand: 5874388,
    CombatHUD__sendSprayCommand: 5876700,
    CustomButton_onButtonPressed: 6075140,
    DisplayObject_x: 32,
    DisplayObject_y: 36,
    DisplayObject_scaleX: 16,
    DisplayObject_scaleY: 28,
    DisplayObject_visible: 8,
    GUI_spriteContainer: 160,
    HashTagCodeGenerator__dtor: 13003324,
    HashTagCodeGenerator__isValid: 13003620,
    LogicGameModeUtil__isTileOnPoisonArea: 13016112,
    LogicTileMap_getTile: 10827572,
    LogicProjectileClient_ctor: 11989404,
    LogicProjectileClient_destruct: 11989516,
    LogicProjectileClient_getData: 11990380,
    LogicProjectileClient_getTargetX: 11990856,
    LogicProjectileClient_getTargetY: 11990864,
    LogicProjectileData__getSpawnAreaEffect: 11514452,
    AreaEffectData__getRadius: 11109908,
    AreaEffectData__getActiveTimeMs: 11109900,
    LogicData_getName: 11289840,
    MapEditorScreen__updateCameraParameters: 8971208,
    MovieClip__getChildClipByName: 13327020,
    MovieClip__setChildVisible: 13328672,
    MovieClip_frameCount: 158,
    Screen__getDpiClass: 15366028,
    Screen__getHeight: 15365296,
    Screen__getWidth: 15365284,
    Screen_heightGlobal: 19935620,
    Screen_widthGlobal: 19935616,
    VTABLE_CHARACTER_DATA: 18898944,
    Control_getCharacter: 8844264,
    Control_getX1: 8842960,
    Control_getX2: 8842976,
    Control_getY1: 8842968,
    Control_getY2: 8842984,
    Control_flipDirection: 19850760,
    Control_controller: 2536,
    Control_movement: 1240,
    Control_isMoving: 186,
    Speed_game: 10204648,
    Speed_getLocal: 12728752,
    Speed_setPosition: 12729108,
    Speed_getLogic: 8890956,
    Speed_pathfind: 13021888,
    Speed_diagonal: 11741260,
    Speed_drain: 11742912,
    Speed_getX: 11920460,
    Speed_getY: 11920468,
    Speed_update: 5046820,
    Speed_characterContext: 16,
    Speed_reset: 3952,
    Speed_value: 564,
    Speed_sequence: 184
  });

  // agent/native/bindings.js
  var signatures = {
    DisplayObject__removeFromParent: ["void", ["pointer"]],
    Speed_game: ["pointer", []],
    Speed_getLocal: ["pointer", ["pointer"]],
    Speed_setPosition: ["pointer", ["pointer", "int", "int", "bool"]],
    Speed_getLogic: ["pointer", ["pointer"]],
    Speed_pathfind: [
      "int",
      ["int", "int", "int", "int", "pointer", "pointer", "bool", "int", "int", "int"]
    ],
    Speed_diagonal: ["int", ["pointer"]],
    Speed_drain: ["void", ["pointer", "int", "int", "pointer", "float"]],
    Speed_getX: ["uint", ["pointer"]],
    Speed_getY: ["uint", ["pointer"]],
    LogicBattleModeClient__getOwnPlayerIndex: ["int", ["pointer"]],
    LogicProjectileData_getRendering: ["int", ["pointer"]],
    LogicProjectileData__isBeam: ["bool", ["pointer"]],
    LogicProjectileData__getSpawnAreaEffect: ["pointer", ["pointer"]],
    AreaEffectData__getRadius: ["int", ["pointer"]],
    AreaEffectData__getActiveTimeMs: ["int", ["pointer"]],
    LogicData_getName: ["pointer", ["pointer"]],
    LogicSkillData__getBehaviour: ["int", ["pointer"]],
    LogicSkillData__getLinkedSkill: ["pointer", ["pointer"]],
    TextField_setText: ["pointer", ["pointer", "pointer"]],
    Name_setupDecorated: ["pointer", ["pointer", "pointer", "pointer"]],
    MovieClip__gotoAndStopFrameIndex: ["pointer", ["pointer", "int"]],
    ResourceManager__isResourceLoaded: ["pointer", ["pointer", "int"]],
    DropGUIContainer__ctorFromExport: ["pointer", ["pointer", "pointer", "pointer"]],
    MovieClip__getTextFieldByName: ["pointer", ["pointer", "pointer"]],
    Stage_addChild: ["pointer", ["pointer", "pointer"]],
    Control_getCharacter: ["pointer", []],
    Control_getX1: ["float", ["pointer"]],
    Control_getX2: ["float", ["pointer"]],
    Control_getY1: ["float", ["pointer"]],
    Control_getY2: ["float", ["pointer"]],
    BattleMode_getInstance: ["pointer", []],
    LogicGameObjectClient_getX: ["int", ["pointer"]],
    LogicGameObjectClient_getY: ["int", ["pointer"]],
    LogicGameObjectClient_getGlobalID: ["uint", ["pointer"]],
    LogicGameObjectClient_getData: ["pointer", ["pointer"]],
    LogicBattleModeClient_getOwnCharacter: ["pointer", ["pointer"]],
    LogicBattleModeClient_getOwnPlayerTeam: ["uint", ["pointer"]],
    LogicBattleModeClient_setClientPredictionMoveTo: ["void", ["pointer", "int", "int", "int"]],
    LogicBattleModeClient__getTileMap: ["pointer", ["pointer"]],
    LogicCharacterData_getCollisionRadius: ["uint", ["pointer"]],
    LogicCharacterData_getSpeed: ["int", ["pointer"]],
    LogicCharacterClient__getWeaponSkill: ["pointer", ["pointer"]],
    LogicCharacterClient__getLinkedCarryable: ["pointer", ["pointer", "pointer"]],
    LogicCharacterClient__getSkillAt: ["pointer", ["pointer", "int"]],
    LogicCharacterClient__isImmuneOrUntargetable: ["bool", ["pointer"]],
    LogicSkillClient__getData: ["pointer", ["pointer", "int"]],
    LogicSkillClient__canActivate: ["bool", ["pointer", "pointer", "pointer"]],
    LogicSkillData__getCastingRange: ["int", ["pointer"]],
    LogicSkillData__getMsBetweenAttacks: ["int", ["pointer"]],
    LogicSkillData__getProjectileData: ["pointer", ["pointer", "int"]],
    LogicProjectileData_getSpeed: ["uint", ["pointer"]],
    LogicProjectileData_getRadius: ["uint", ["pointer"]],
    LogicProjectileClient_getTargetX: ["int", ["pointer"]],
    LogicProjectileClient_getData: ["pointer", ["pointer"]],
    LogicProjectileClient_getTargetY: ["int", ["pointer"]],
    BattleScreen_fireWrapperFn: ["int", ["pointer", "pointer"]],
    ClientInput_constructor_int: ["pointer", ["pointer", "int"]],
    ClientInputManager_addInput: ["void", ["pointer", "pointer"]],
    CombatHUD__sendPinCommand: ["void", ["int"]],
    CombatHUD__sendSprayCommand: ["void", ["int"]],
    operator_new: ["pointer", ["ulong"]],
    StringCtor: ["pointer", ["pointer", "pointer"]],
    ScString_destruct: ["pointer", ["pointer"]],
    TeamChatMessage__ctor: ["void", ["pointer"]],
    MessageManager__sendMessage: ["void", ["pointer", "pointer"]],
    ResourceManager__getCSV: ["pointer", ["pointer"]],
    CSVRow__getName: ["pointer", ["pointer"]]
  };
  function createBindings(base) {
    const cache = /* @__PURE__ */ new Map();
    return new Proxy(
      {},
      {
        get(_, name) {
          if (!Object.hasOwn(signatures, name))
            throw new Error(`Unknown native function: ${String(name)}`);
          if (!cache.has(name)) {
            const [result, args] = signatures[name];
            cache.set(name, new NativeFunction(base.add(offsets[name]), result, args));
          }
          return cache.get(name);
        }
      }
    );
  }
  var valid = (pointer) => pointer != null && !pointer.isNull();
  function* pointerArray(array, count) {
    let bytes = null;
    try {
      bytes = new DataView(array.readByteArray(count * 8));
    } catch {
    }
    for (let index = 0; index < count; index++) {
      try {
        if (!bytes) {
          yield array.add(index * 8).readPointer();
          continue;
        }
        const low = bytes.getUint32(index * 8, true), high = bytes.getUint32(index * 8 + 4, true);
        if (low || high)
          yield ptr("0x" + high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0"));
      } catch {
      }
    }
  }
  function readString(value, max = 256) {
    if (!valid(value)) return null;
    const length = value.add(offsets.ScString_length).readS32();
    if (length < 0 || length > max) return null;
    if (length === 0) return "";
    const storage = value.add(offsets.ScString_data);
    const data = length <= 7 ? storage : storage.readPointer();
    return valid(data) ? data.readUtf8String(length) : null;
  }
  function withString(native, text, callback) {
    const string = Memory.alloc(32);
    native.StringCtor(string, Memory.allocUtf8String(text));
    try {
      return callback(string);
    } finally {
      native.ScString_destruct(string);
    }
  }

  // agent/native/module.js
  var attempt = (callback, fallback = null) => {
    try {
      return callback();
    } catch {
      return fallback;
    }
  };
  function findModule(name) {
    const loaded = attempt(() => Process.findModuleByName(name));
    if (loaded) return loaded;
    let ranges = [];
    try {
      ranges = Process.enumerateRanges({ protection: "r--", coalesce: false });
    } catch {
    }
    for (const range of ranges) {
      if (range.file?.offset !== 0 || !range.file.path.toLowerCase().endsWith("/" + name.toLowerCase()))
        continue;
      return { name, path: range.file.path, base: range.base, size: range.size };
    }
    try {
      const mappings = File.readAllText("/proc/self/maps").trim().split("\n");
      const rows = mappings.map((line) => line.trim().split(/\s+/)).filter(
        (parts) => parts.at(-1)?.toLowerCase().endsWith("/" + name.toLowerCase())
      );
      const first = rows.find((parts) => /^0+$/.test(parts[2]));
      if (first) {
        const base = ptr("0x" + first[0].split("-")[0]);
        const end = ptr("0x" + rows.at(-1)[0].split("-")[1]);
        return { name, path: first.at(-1), base, size: end.sub(base).toUInt32() };
      }
    } catch {
    }
    return null;
  }
  function findExport(name, libraries = ["libEGL.so", "libEGL.so.1"]) {
    const modules = [
      ...libraries.map((name2) => attempt(() => Process.findModuleByName(name2))),
      ...attempt(() => Process.enumerateModules(), []).filter(
        (module) => /libEGL(?:\.so(?:\.\d+)?)?$/i.test(module.name)
      )
    ];
    for (const module of modules) {
      const address2 = attempt(() => module?.findExportByName?.(name));
      if (valid(address2)) return address2;
    }
    for (const library of libraries) {
      const mapped = findModule(library);
      const module = mapped && attempt(() => Process.findModuleByAddress(mapped.base));
      const address2 = attempt(() => module?.findExportByName?.(name));
      if (valid(address2)) return address2;
    }
    const address = attempt(
      () => typeof Module.findGlobalExportByName === "function" ? Module.findGlobalExportByName(name) : Module.findExportByName(null, name)
    );
    if (valid(address)) return address;
    if (name.startsWith("gl")) {
      const lookup = findExport("eglGetProcAddress");
      if (lookup) {
        const resolved = new NativeFunction(lookup, "pointer", ["pointer"])(
          Memory.allocUtf8String(name)
        );
        if (valid(resolved)) return resolved;
      }
    }
    return null;
  }
  function waitForEngine(resources, { timeoutMs = Infinity, intervalMs = 50 } = {}) {
    if (Process.arch !== "arm64" || Process.pointerSize !== 8)
      throw new Error("Android arm64 is required");
    return new Promise((resolve, reject) => {
      let settled = false, timer = null;
      const deadline = Date.now() + timeoutMs;
      function finish(error, module) {
        if (settled) return;
        settled = true;
        if (timer !== null) clearInterval(timer);
        if (error) reject(error);
        else resolve(module);
      }
      resources.own(() => finish(new Error("Start cancelled")));
      function poll() {
        try {
          const module = findModule("libg.so");
          if (module) finish(null, module);
          else if (Date.now() >= deadline) finish(new Error("libg.so load timed out"));
        } catch (error) {
          finish(error);
        }
      }
      poll();
      if (!settled) timer = setInterval(poll, intervalMs);
    });
  }

  // ../bundle/node_modules/@noble/hashes/_u64.js
  var fromNumH = (n) => n / 2 ** 32 | 0;
  var fromNumL = (n) => n >>> 0;
  function setU64FromNum(view, byteOffset, n, isLE) {
    const h = fromNumH(n);
    const l = fromNumL(n);
    view.setUint32(byteOffset, isLE ? l : h, isLE);
    view.setUint32(byteOffset + 4, isLE ? h : l, isLE);
  }

  // ../bundle/node_modules/@noble/hashes/utils.js
  function isBytes(a) {
    return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in a && a.BYTES_PER_ELEMENT === 1;
  }
  var atitle = (title) => title ? `"${title}" ` : "";
  function anumber(n, title = "") {
    if (typeof n !== "number")
      throw new TypeError(atitle(title) + "expected number, got " + typeof n);
    if (!Number.isSafeInteger(n) || n < 0)
      throw new RangeError(atitle(title) + "expected integer >= 0, got " + n);
    return n;
  }
  function abytes(value, length, title = "") {
    if (isBytes(value) && (length === void 0 || value.length === length))
      return value;
    if (length !== void 0)
      anumber(length, "length");
    const bytes = isBytes(value);
    const ofLen = length !== void 0 ? ` of length ${length}` : "";
    const got = bytes ? `length=${value.length}` : `type=${typeof value}`;
    const message = atitle(title) + "expected Uint8Array" + ofLen + ", got " + got;
    if (!bytes)
      throw new TypeError(message);
    throw new RangeError(message);
  }
  var aobject = (value, label) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new TypeError((label === "object" ? "" : `"${label}" `) + "expected object, got type=" + typeof value);
  };
  var aopts = (value, label) => {
    aobject(value, label);
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
      throw new TypeError(`"${label}" expected plain object`);
    if (Object.hasOwn(value, "__proto__"))
      throw new TypeError(`"${label}.__proto__" is not allowed`);
  };
  function aexists(instance, checkFinished = true) {
    if (instance.destroyed)
      throw new Error("hash was destroyed");
    if (checkFinished && instance.finished)
      throw new Error("digest() was already called");
  }
  function aoutput(out, instance) {
    abytes(out, void 0, "output");
    const min = instance.outputLen;
    if (!(out.length >= min)) {
      throw new RangeError('"output" expected length >= ' + min);
    }
  }
  function clean(...arrays) {
    for (let i = 0; i < arrays.length; i++) {
      arrays[i].fill(0);
    }
  }
  function createView(arr) {
    return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
  }
  function rotr(word, shift) {
    return word << 32 - shift | word >>> shift;
  }
  function checkOpts(defaults, opts, title = "opts") {
    aopts(defaults, "defaults");
    if (opts !== void 0)
      aopts(opts, title);
    const merged = Object.assign(/* @__PURE__ */ Object.create(null), defaults, opts);
    return merged;
  }
  function createHasher(hashCons, info = {}) {
    if (typeof hashCons !== "function")
      throw new TypeError('"hashCons" expected function, got type=' + typeof hashCons);
    info = checkOpts({}, info, "info");
    const hashC = (msg, opts) => hashCons(opts).update(msg).digest();
    const tmp = hashCons(void 0);
    hashC.outputLen = tmp.outputLen;
    hashC.blockLen = tmp.blockLen;
    hashC.canXOF = tmp.canXOF;
    hashC.create = (opts) => hashCons(opts);
    Object.assign(hashC, info);
    return Object.freeze(hashC);
  }
  var oidNist = (suffix) => ({
    // Current NIST hashAlgs suffixes used here fit in one DER subidentifier octet.
    // Larger suffix values would need base-128 OID encoding and a different length byte.
    oid: Uint8Array.from([6, 9, 96, 134, 72, 1, 101, 3, 4, 2, suffix])
  });

  // ../bundle/node_modules/@noble/hashes/_md.js
  function Chi(a, b, c) {
    return a & b ^ ~a & c;
  }
  function Maj(a, b, c) {
    return a & b ^ a & c ^ b & c;
  }
  var HashMD = class {
    blockLen;
    outputLen;
    canXOF = false;
    padOffset;
    isLE;
    // For partial updates less than block size
    buffer;
    view;
    finished = false;
    length = 0;
    pos = 0;
    destroyed = false;
    constructor(blockLen, outputLen, padOffset, isLE) {
      this.blockLen = blockLen;
      this.outputLen = outputLen;
      this.padOffset = padOffset;
      this.isLE = isLE;
      this.buffer = new Uint8Array(blockLen);
      this.view = createView(this.buffer);
    }
    update(data) {
      aexists(this);
      abytes(data);
      const { view, buffer, blockLen } = this;
      const len = data.length;
      let processed = false;
      for (let pos = 0; pos < len; ) {
        const take = Math.min(blockLen - this.pos, len - pos);
        if (take === blockLen) {
          const dataView = createView(data);
          for (; blockLen <= len - pos; pos += blockLen)
            this.process(dataView, pos);
          processed = true;
          continue;
        }
        buffer.set(pos === 0 && take === len ? data : data.subarray(pos, pos + take), this.pos);
        this.pos += take;
        pos += take;
        if (this.pos === blockLen) {
          this.process(view, 0);
          this.pos = 0;
          processed = true;
        }
      }
      this.length += data.length;
      if (processed)
        this.roundClean();
      return this;
    }
    digestInto(out) {
      aexists(this);
      aoutput(out, this);
      this.finished = true;
      const { buffer, view, blockLen, isLE } = this;
      let { pos } = this;
      buffer[pos++] = 128;
      buffer.fill(0, pos);
      if (this.padOffset > blockLen - pos) {
        this.process(view, 0);
        buffer.fill(0);
      }
      setU64FromNum(view, blockLen - 8, this.length * 8, isLE);
      this.process(view, 0);
      this.roundClean();
      const oview = out === buffer ? view : createView(out);
      const len = this.outputLen;
      const outLen = len / 4;
      const state = this.get();
      if (len % 4 || outLen > state.length)
        throw new Error("invalid outputLen");
      for (let i = 0; i < outLen; i++)
        oview.setUint32(4 * i, state[i], isLE);
    }
    digest() {
      const { buffer, outputLen } = this;
      this.digestInto(buffer);
      const res = buffer.slice(0, outputLen);
      this.destroy();
      return res;
    }
    _cloneIntoMeta(to) {
      const { buffer, length, finished, destroyed, pos } = this;
      to.destroyed = destroyed;
      to.finished = finished;
      to.length = length;
      to.pos = pos;
      if (pos)
        to.buffer.set(buffer);
      return to;
    }
    clone() {
      return this._cloneInto();
    }
  };
  var SHA256_IV = /* @__PURE__ */ Uint32Array.from([
    1779033703,
    3144134277,
    1013904242,
    2773480762,
    1359893119,
    2600822924,
    528734635,
    1541459225
  ]);

  // ../bundle/node_modules/@noble/hashes/sha2.js
  var SHA256_K = /* @__PURE__ */ Uint32Array.from([
    1116352408,
    1899447441,
    3049323471,
    3921009573,
    961987163,
    1508970993,
    2453635748,
    2870763221,
    3624381080,
    310598401,
    607225278,
    1426881987,
    1925078388,
    2162078206,
    2614888103,
    3248222580,
    3835390401,
    4022224774,
    264347078,
    604807628,
    770255983,
    1249150122,
    1555081692,
    1996064986,
    2554220882,
    2821834349,
    2952996808,
    3210313671,
    3336571891,
    3584528711,
    113926993,
    338241895,
    666307205,
    773529912,
    1294757372,
    1396182291,
    1695183700,
    1986661051,
    2177026350,
    2456956037,
    2730485921,
    2820302411,
    3259730800,
    3345764771,
    3516065817,
    3600352804,
    4094571909,
    275423344,
    430227734,
    506948616,
    659060556,
    883997877,
    958139571,
    1322822218,
    1537002063,
    1747873779,
    1955562222,
    2024104815,
    2227730452,
    2361852424,
    2428436474,
    2756734187,
    3204031479,
    3329325298
  ]);
  var SHA256_W = /* @__PURE__ */ new Uint32Array(64);
  var SHA2_32B = class extends HashMD {
    // We cannot use array here since array allows indexing by variable
    // which means optimizer/compiler cannot use registers.
    // Numeric initializers matter: starting the fields as `undefined` changes
    // V8's field representation and makes sha256 3x slower (measured).
    A = 0;
    B = 0;
    C = 0;
    D = 0;
    E = 0;
    F = 0;
    G = 0;
    H = 0;
    constructor(outputLen, IV) {
      super(64, outputLen, 8, false);
      this.A = IV[0] | 0;
      this.B = IV[1] | 0;
      this.C = IV[2] | 0;
      this.D = IV[3] | 0;
      this.E = IV[4] | 0;
      this.F = IV[5] | 0;
      this.G = IV[6] | 0;
      this.H = IV[7] | 0;
    }
    get() {
      const { A, B, C, D, E, F, G, H } = this;
      return [A, B, C, D, E, F, G, H];
    }
    // prettier-ignore
    set(A, B, C, D, E, F, G, H) {
      this.A = A | 0;
      this.B = B | 0;
      this.C = C | 0;
      this.D = D | 0;
      this.E = E | 0;
      this.F = F | 0;
      this.G = G | 0;
      this.H = H | 0;
    }
    _cloneInto(to) {
      (to ||= new this.constructor()).set(...this.get());
      return this._cloneIntoMeta(to);
    }
    process(view, offset) {
      for (let i = 0; i < 16; i++, offset += 4)
        SHA256_W[i] = view.getUint32(offset, false);
      for (let i = 16; i < 64; i++) {
        const W15 = SHA256_W[i - 15];
        const W2 = SHA256_W[i - 2];
        const s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ W15 >>> 3;
        const s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ W2 >>> 10;
        SHA256_W[i] = s1 + SHA256_W[i - 7] + s0 + SHA256_W[i - 16] | 0;
      }
      let { A, B, C, D, E, F, G, H } = this;
      for (let i = 0; i < 64; i++) {
        const sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25);
        const T1 = H + sigma1 + Chi(E, F, G) + SHA256_K[i] + SHA256_W[i] | 0;
        const sigma0 = rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22);
        const T2 = sigma0 + Maj(A, B, C) | 0;
        H = G;
        G = F;
        F = E;
        E = D + T1 | 0;
        D = C;
        C = B;
        B = A;
        A = T1 + T2 | 0;
      }
      A = A + this.A | 0;
      B = B + this.B | 0;
      C = C + this.C | 0;
      D = D + this.D | 0;
      E = E + this.E | 0;
      F = F + this.F | 0;
      G = G + this.G | 0;
      H = H + this.H | 0;
      this.set(A, B, C, D, E, F, G, H);
    }
    roundClean() {
      clean(SHA256_W);
    }
    destroy() {
      this.destroyed = true;
      this.set(0, 0, 0, 0, 0, 0, 0, 0);
      clean(this.buffer);
    }
  };
  var _SHA256 = class extends SHA2_32B {
    constructor() {
      super(32, SHA256_IV);
    }
  };
  var sha256 = /* @__PURE__ */ createHasher(
    () => new _SHA256(),
    /* @__PURE__ */ oidNist(1)
  );

  // agent/native/input.js
  function hash(block, message) {
    const input = new Uint8Array(block.length + message.length);
    input.set(block);
    input.set(message, block.length);
    return sha256(input);
  }
  function inputToken(key, command, constants, innerMask, outerMask) {
    const view = new DataView(command.buffer, command.byteOffset, command.byteLength);
    const type = view.getUint32(4, true);
    const message = new Uint8Array(20);
    message.set(command.subarray(4, 16));
    message.set(command.subarray(0, 4), 12);
    new DataView(message.buffer).setUint32(16, constants[type] ?? 3735928559, true);
    const block = (mask, pad) => {
      const bytes = new Uint8Array(64).fill(pad);
      for (let i = 0; i < 16; i++) bytes[i] = key[i] ^ mask[i];
      return bytes;
    };
    const digest = hash(block(outerMask, 92), hash(block(innerMask, 54), message));
    return Math.max(1, digest[0] | (digest[1] & 127) << 8);
  }
  function createInput(base, native) {
    let constants;
    let inner, outer;
    const free = new NativeFunction(
      Process.getModuleByName("libc.so").getExportByName("free"),
      "void",
      ["pointer"]
    );
    return (_logic, type, fill) => {
      const battle = native.BattleMode_getInstance();
      if (!valid(battle)) return false;
      const manager = battle.add(offsets.BattleMode_clientInputManager).readPointer();
      if (!valid(manager)) return false;
      const input = native.operator_new(72);
      if (!valid(input)) throw new Error("ClientInput allocation failed");
      let transferred = false;
      try {
        input.writeByteArray(new Uint8Array(72));
        native.ClientInput_constructor_int(input, type);
        fill?.(input);
        if (battle.add(offsets.BattleMode_hashEnabled).readU8() !== 0) {
          if (!constants) {
            const data = new DataView(
              base.add(offsets.ClientInput_typeConstantTable).readByteArray(23 * 4)
            );
            const table = Array.from({ length: 23 }, (_, i) => data.getUint32(i * 4, true));
            const innerMask = new Uint8Array(base.add(offsets.ClientInput_hashInnerMask).readByteArray(16));
            const outerMask = new Uint8Array(base.add(offsets.ClientInput_hashOuterMask).readByteArray(16));
            constants = table;
            inner = innerMask;
            outer = outerMask;
          }
          const key = new Uint8Array(battle.add(offsets.BattleMode_hashKey).readByteArray(16));
          const command = new Uint8Array(input.add(4).readByteArray(16));
          input.add(52).writeU32(inputToken(key, command, constants, inner, outer));
        }
        native.ClientInputManager_addInput(manager, input);
        transferred = true;
        return true;
      } finally {
        if (!transferred) free(input);
      }
    };
  }

  // agent/data/calibration.js
  var lead = Object.freeze({
    "8BIT": 70,
    AMBER: 83,
    ANGELO: 60,
    BEA: 56,
    BELLE: 56,
    BO: 74,
    BONNIE: 59,
    BROCK: 70,
    BYRON: 59,
    CARL: 76,
    CLANCY: 72,
    COLETTE: 57,
    COLT: 62,
    EVE: 75,
    FINX: 68,
    GALE: 68,
    GRAY: 56,
    GRIFF: 68,
    GUS: 68,
    JAE: 60,
    JANET: 65,
    JESS: 72,
    LILY: 68,
    LOU: 60,
    MAISIE: 78,
    MANDY: 65,
    MAX: 68,
    MEG: 54,
    MRP: 65,
    NANI: 98,
    OTIS: 60,
    MJ: 69,
    PEARL: 69,
    PENNY: 61,
    PIPER: 56,
    RICK: 68,
    RT: 55,
    RUFFS: 66,
    SPIKE: 65,
    SQUEAK: 74,
    STU: 60,
    SURGE: 72
  });
  var aliases = Object.freeze({
    "8-BIT": "8BIT",
    EL_PRIMO: "PRIMO",
    ELPRIMO: "PRIMO",
    MR_P: "MRP",
    "MR.P": "MRP",
    LARRY_AND_LAWRIE: "TWINS",
    LOLA: "LOLLA",
    MELODIE: "MELODY",
    JESSIE: "JESS",
    DYNAMIKE: "MIKE",
    DARRYL: "BARRELBOT",
    HANK: "FISHTANK",
    MOE: "DIGGER",
    GLOWY: "GLOWBERT",
    BOLT: "BOLDER",
    KENJI: "SAMURAI",
    TARA: "TARO",
    RICO: "RICK",
    STARR_NOVA: "STELLA",
    PAM: "MJ",
    SAM: "BRONSON",
    "JAE-YONG": "JAE",
    JAE_YONG: "JAE"
  });
  var kinds = Object.freeze({
    GunslingerProjectile: {
      fit: "thin"
    },
    GunslingerOverchargedProjectile: {
      fit: "thin",
      maxRange: 2600
    },
    BeeSniperProjectile: {
      fit: "thin",
      maxRange: 3e3
    },
    BeeSniperCirclingProjectile: {
      fit: "orbit",
      blob: true
    },
    BeeSniperChargedProjectile: {
      fit: "long",
      strip: true,
      maxRange: 2200
    },
    BeeSniperUltiProjectile: {
      fit: "orbit",
      blob: true
    },
    PiperHandgunProjectile: {
      fit: "half",
      maxRange: 2200
    },
    SniperProjectile: {
      fit: "long",
      strip: true
    },
    BeamerProjectile: {
      fit: "ray",
      chargedRange: 3900,
      speedMul: 1.15,
      strip: true
    },
    BulletstormLastShotProjectile: {
      fit: "long",
      maxRange: 3300
    },
    BulletstormOnShellPickedUpProjectile: {
      fit: "plain",
      maxRange: 3300
    },
    ElectroSniperProjectile: {
      fit: "long",
      strip: true
    },
    ElectroSniperMutantProjectile: {
      fit: "long",
      strip: true
    },
    ElectroSniperUltiProjectile: {
      fit: "broad"
    },
    ElectroSniperOverchargedUltiProjectile: {
      fit: "broad"
    },
    ElectroSniperBounceProjectile: {
      fit: "half"
    },
    ElectroSniperSecondaryProjectile_001: {
      fit: "half"
    },
    HookProjectile: {
      fit: "long"
    },
    SnakeOilProjectile: {
      fit: "long",
      strip: true
    },
    SnakeOilUltiProjectile: {
      fit: "broad",
      blob: true
    },
    SnakeOilHyperUltiProjectile: {
      fit: "broad",
      blob: true
    },
    HookProjectile2: {
      drop: true
    },
    SoulCollectorProjectile: {
      fit: "plain"
    },
    SoulCollectorUlti: {
      fit: "broad",
      blob: true
    },
    MosquitoProjectile: {
      fit: "thin"
    },
    MosquitoProjectilePoison: {
      fit: "long",
      strip: true,
      maxRange: 3300
    },
    SpeedyProjectile: {
      fit: "thin"
    },
    SpeedyOverchargedProjectile: {
      fit: "thin"
    },
    RollerProjectile: {
      fit: "broad"
    },
    RollerGadgetProjectile: {
      fit: "plain"
    },
    BowDudeProjectile: {
      fit: "plain"
    },
    BowDudeOverchargedProjectile: {
      fit: "plain"
    },
    BowDudeProjectileTripWire: {
      fit: "long",
      blob: true
    },
    BowDudeProjectileTripWireBuddy: {
      fit: "long",
      blob: true
    },
    BowDudeGadgetSkillProjectile: {},
    BowDudeGadgetSkillProjectileBuddy: {},
    BowDudeSpawnMineProjectile: {
      drop: true
    },
    BowDudeSpawnOverchargedMineProjectile: {
      drop: true
    },
    RocketGirlProjectile: {
      fit: "thick",
      blast: true,
      lockPath: true,
      growR: 280
    },
    RocketGirlGadgetProjectile: {
      fit: "broad",
      maxRange: 3e3
    },
    RocketGirlUltiProjectile: {
      fit: "thick",
      blast: true,
      growR: 280
    },
    RocketGirlUltiOverchargedProjectile: {
      fit: "thick",
      blast: true,
      growR: 280
    },
    CannonGirlProjectile: {
      fit: "long",
      strip: true
    },
    CannonGirlSmallProjectile: {
      fit: "broad"
    },
    CannonGirlChainProjectile: {
      fit: "half"
    },
    CannonGirlExplosionProjectileOvercharged: {
      fit: "long",
      blob: true
    },
    KnightProjectile1: {
      fit: "thick"
    },
    KnightProjectile2: {
      fit: "thick"
    },
    KnightProjectile3: {
      fit: "thick"
    },
    KnightUltiProjectile: {
      fit: "thick"
    },
    DuplicatorProjectile: {
      fit: "long"
    },
    OverchargedDuplicatorProjectile: {
      fit: "long"
    },
    DuplicatorUltiProjectile: {
      fit: "broad",
      blob: true
    },
    OverchargedDuplicatorUltiProjectile: {
      fit: "broad",
      blob: true
    },
    SpawnerDudeProjectile: {
      fit: "long",
      strip: true,
      growR: 250
    },
    SpawnerDudeMutantProjectile: {
      fit: "long"
    },
    SpawnerDudeIndirectProjectile: {
      fit: "broad",
      blob: true
    },
    SpawnerDudeUltiProjectile: {
      fit: "broad",
      blob: true
    },
    SpawnerDudeOverchargedUltiProjectile: {
      fit: "broad",
      blob: true
    },
    CocoonerProjectile: {
      fit: "long",
      strip: true,
      growR: 150,
      reachAdj: -150
    },
    CocoonerProjectile2: {
      fit: "long",
      growR: 150,
      home: true
    },
    CocoonerUltiProjectile: {
      fit: "broad",
      blob: true
    },
    CocoonerOverchargedUltiProjectile: {
      fit: "broad",
      blob: true
    },
    AmbusherProjectile: {
      fit: "thick"
    },
    AmbusherUltiProjectile: {
      fit: "long"
    },
    AmbusherUltiProjectile2: {
      fit: "long"
    },
    AmbusherOverchargedUltiProjectile: {
      fit: "long"
    },
    CrabProjectile: {
      fit: "long",
      strip: true
    },
    CrabUltiProjectile: {
      fit: "broad"
    },
    CrabOverchargedUltiProjectile: {
      fit: "broad"
    },
    CrabOverchargedUltiReturnProjectile: {
      fit: "broad"
    },
    FishTankUltiProjectile: {
      fit: "broad"
    },
    FishTankUltiProjectileSmall: {
      fit: "broad"
    },
    CookerProjectile: {
      fit: "long",
      strip: true,
      reachAdj: -450
    },
    MaisieProjectile: {
      fit: "long",
      strip: true,
      lockPath: true,
      reachAdj: 900,
      fade: true,
      fadeBase: 786.63,
      fadeK: 1231e-6
    },
    TrickShotDudeProjectile: {
      fit: "thin"
    },
    TrickShotDudeUltiProjectile: {
      fit: "thin"
    },
    TrickShotDudeOverchargedProjectile: {
      fit: "thin"
    },
    ControllerProjectile: {
      fit: "broad",
      growR: 150,
      reachAdj: 600
    },
    ControllerArchetypeCollabProjectileLvl1: {
      fit: "plain"
    },
    ControllerArchetypeCollabProjectileLvl2: {
      fit: "plain"
    },
    ControllerArchetypeCollabProjectileLvl3: {
      fit: "plain"
    },
    ControllerUltiProjectile: {
      drop: true
    },
    ControllerUltiOverchargedProjectile: {
      drop: true
    },
    AxeJugglerProjectile: {
      fit: "broad",
      reachAdj: 200
    },
    AxeJugglerProjectile2: {
      fit: "long"
    },
    AxeJugglerOverchargedProjectile2: {
      fit: "long"
    },
    SplitterProjectile: {
      fit: "long"
    },
    ArtilleryDudeProjectile: {
      fit: "broad",
      strip: true
    },
    ArtilleryDudeProjectile2: {
      fit: "thin"
    },
    ArtilleryDudeUltiProjectile: {
      fit: "broad",
      blob: true
    },
    ArtilleryDudeOverchargedUltiProjectile: {
      fit: "broad",
      blob: true
    },
    ArtilleryDudeTurretProjectile: {
      drop: true
    },
    ArtilleryDudeOverchargedTurretProjectile: {
      drop: true
    },
    PercenterProjectile: {
      fit: "long",
      strip: true,
      lockPath: true,
      maxRange: 2800
    },
    PercenterOverchargedProjectile: {
      fit: "long",
      strip: true,
      lockPath: true,
      maxRange: 2800
    },
    MeepleProjectile: {
      fit: "plain",
      growR: 150,
      reachAdj: 200
    },
    MeepleUltiProjectile: {
      fit: "broad",
      blob: true
    },
    MeepleOverchargedUltiProjectile: {
      fit: "broad",
      blob: true
    },
    MeepleWallProjectile: {
      drop: true
    },
    ShamanProjectile: {
      fit: "long",
      strip: true
    },
    CoopRangedEnemyProjectile: {
      maxRange: 2500
    },
    SniperHomingProjectile: {
      fit: "long",
      maxRange: 3500,
      growR: 100,
      strip: true
    },
    MechanicProjectile2: {
      fit: "fallback",
      maxRange: 2e3
    },
    MechanicProjectile3: {
      fit: "fallback",
      maxRange: 2e3
    },
    DoorManCaneGadgetProjectile: {
      fit: "fallback",
      maxRange: 3e3
    },
    MummyProjectile: {
      fit: "long",
      growR: 150,
      reachAdj: -750,
      fade: true,
      fadeBase: 4461.04,
      fadeK: -971e-6
    },
    WhirlwindProjectile: {
      fit: "long",
      growR: 250,
      reachAdj: -250,
      lockPath: true
    },
    WhirlwindProjectile2: {
      growR: 250,
      home: true
    },
    MorningstarProjectile: {
      growR: 150,
      maxRange: 2700
    },
    MorningstarProjectileRecall: {
      growR: 150,
      home: true
    },
    AlternatorHealProjectile: {
      fit: "fallback",
      maxRange: 2800
    },
    AlternatorDamageProjectile: {
      fit: "fallback",
      maxRange: 2800
    },
    KickerDudeProjectile2: {
      fit: "fallback",
      maxRange: 2200
    },
    DancerProjectileSingle: {
      fit: "fallback",
      maxRange: 2700
    },
    DancerProjectileDouble: {
      fit: "fallback",
      maxRange: 2500
    },
    DancerProjectileTriple: {
      fit: "fallback",
      maxRange: 1700
    }
  });
  var fits = Object.freeze({
    orbit: {
      grow: 0.65,
      pad: 120
    },
    long: {
      grow: 0.55,
      pad: 90
    },
    thick: {
      grow: 0.6,
      pad: 100
    },
    broad: {
      grow: 0.45,
      pad: 70
    },
    half: {
      grow: 0.4,
      pad: 50
    },
    plain: {
      grow: 0.45,
      pad: 60
    },
    ray: {
      grow: 0.5,
      pad: 80
    },
    thin: {
      grow: 0.35,
      pad: 40
    },
    fallback: {
      grow: 0.45,
      pad: 60
    }
  });
  var skipSkills = Object.freeze([
    "ShamanUlti",
    "MechanicUlti",
    "ClusterBombDudeUlti",
    "ArcadeUlti",
    "ArtilleryDudeUlti",
    "SoulCollectorUlti",
    "MinigunDudeUlti",
    "KnightUlti",
    "DuplicatorUlti",
    "TwinsUlti",
    "SpawnerDudeUlti",
    "ConductorUlti",
    "MeepleUlti",
    "FleaUlti",
    "ReviverUlti",
    "VoodooUlti",
    "ShadowdemonUlti",
    "RollerUlti",
    "SniperUlti",
    "EnragerUlti",
    "PowerLevelerUlti",
    "DoorManUlti",
    "ConductorUltiSpawn"
  ]);

  // agent/data/brawlers.js
  function canonicalName(value) {
    if (!value) return null;
    const name = String(value).trim().toUpperCase().replace(/\s+/g, "_");
    return aliases[name] ?? name;
  }

  // agent/native/world.js
  var World = class {
    #native;
    #base;
    #battle = null;
    #shots = /* @__PURE__ */ new Map();
    #destroyed = [];
    #characters = /* @__PURE__ */ new Map();
    #ranges = /* @__PURE__ */ new Map();
    #harvested = /* @__PURE__ */ new Set();
    #names = /* @__PURE__ */ new Map();
    #friendly = /* @__PURE__ */ new Set();
    #dirty = true;
    #gridAttempt = -Infinity;
    generation = 0;
    snapshot = null;
    grid = null;
    constructor(base, native) {
      this.#base = base;
      this.#native = native;
    }
    invalidateGrid() {
      this.#dirty = true;
      this.#gridAttempt = -Infinity;
    }
    reset() {
      this.generation++;
      this.#shots.clear();
      this.#destroyed = [];
      this.#characters.clear();
      this.#ranges.clear();
      this.#harvested.clear();
      this.#names.clear();
      this.#friendly.clear();
      this.snapshot = null;
      this.grid = null;
      this.#dirty = true;
      this.#gridAttempt = -Infinity;
    }
    #attempt(callback, fallback = null) {
      try {
        return callback();
      } catch {
        return fallback;
      }
    }
    #position(pointer) {
      return {
        x: this.#native.LogicGameObjectClient_getX(pointer),
        y: this.#native.LogicGameObjectClient_getY(pointer)
      };
    }
    #name(data) {
      return this.#attempt(() => {
        const name = data.add(offsets.HeroData_namePtr).readPointer().readCString();
        return name?.startsWith("hero_icon_") ? canonicalName(name.slice(10)) : null;
      });
    }
    #dataName(data) {
      return this.#attempt(() => readString(this.#native.LogicData_getName(data), 128)) || this.#attempt(() => readString(data.add(offsets.LogicProjectileClient_dataName).readPointer(), 128));
    }
    #harvest(pointer, force = false) {
      const key = pointer.toString();
      if (!force && this.#harvested.has(key)) return;
      const n = this.#native;
      let found = false;
      const collect = (skill) => {
        if (!valid(skill)) return;
        found = true;
        const range = n.LogicSkillData__getCastingRange(skill) * 100;
        if (range <= 0) return;
        for (let index = 0; index < 4; index++) {
          const projectile = n.LogicSkillData__getProjectileData(skill, index);
          if (!valid(projectile)) continue;
          const name = this.#dataName(projectile);
          if (name) {
            this.#ranges.set(name, Math.max(range, this.#ranges.get(name) ?? 0));
            found = true;
          }
        }
      };
      this.#attempt(() => collect(n.LogicCharacterClient__getWeaponSkill(pointer)));
      for (let slot = 0; slot < 8; slot++)
        this.#attempt(() => {
          const skill = n.LogicCharacterClient__getSkillAt(pointer, slot);
          if (valid(skill))
            for (let hyper = 0; hyper < 2; hyper++)
              this.#attempt(() => collect(n.LogicSkillClient__getData(skill, hyper)));
        });
      if (found) this.#harvested.add(key);
    }
    #character(pointer, data, own = false) {
      const n = this.#native, id = n.LogicGameObjectClient_getGlobalID(pointer);
      if (!own && pointer.add(offsets.GameObj_deadFlag).readU32()) return null;
      let cached = this.#names.get(id);
      if (!cached || !cached.data.equals(data)) {
        cached = { data, name: this.#name(data) };
        this.#names.set(id, cached);
      }
      const name = cached.name;
      const radius = this.#attempt(() => n.LogicCharacterData_getCollisionRadius(data), 0);
      if (!own && !name && radius <= 0) return null;
      const body = this.#attempt(() => {
        const linked = pointer.add(offsets.LogicCharacterClient_body).readPointer();
        return valid(linked) && !linked.equals(pointer) && linked.readPointer().equals(pointer.readPointer()) ? linked : pointer;
      }, pointer);
      const weapon = this.#attempt(() => n.LogicCharacterClient__getWeaponSkill(pointer));
      const playerIndex = this.#attempt(
        () => pointer.add(offsets.LogicGameObjectClient_ownerIndex).readS32(),
        -1
      );
      const character = {
        ...this.#position(body),
        id,
        pointer,
        data,
        name,
        radius: radius || (own ? 60 : 0),
        speed: this.#attempt(() => n.LogicCharacterData_getSpeed(data), own ? 720 : 0),
        team: pointer.add(offsets.GameObj_team).readU32(),
        playerIndex,
        weapon,
        range: valid(weapon) ? this.#attempt(() => n.LogicSkillData__getCastingRange(weapon) * 100, 0) : 0,
        kind: name ? "player" : "spawnable"
      };
      if (name || own) {
        if (playerIndex >= 0) this.#characters.set(playerIndex, character);
        this.#harvest(pointer);
      }
      return character;
    }
    capture(pointer, data, now = Date.now()) {
      if (!valid(pointer)) return;
      const n = this.#native, id = n.LogicGameObjectClient_getGlobalID(pointer);
      const existing = this.#shots.get(id);
      if (existing) {
        existing.pointer = pointer;
        existing.seenAt = now;
        return;
      }
      if (!valid(data)) data = this.#attempt(() => n.LogicProjectileClient_getData(pointer));
      if (!valid(data)) data = n.LogicGameObjectClient_getData(pointer);
      if (!valid(data)) return;
      const position = this.#position(pointer), speed = Math.max(1, n.LogicProjectileData_getSpeed(data));
      const radius = Math.max(0, n.LogicProjectileData_getRadius(data));
      const rendering = this.#attempt(() => n.LogicProjectileData_getRendering(data), 0);
      const angle = rendering === 3 ? this.#attempt(() => pointer.add(offsets.Projectile_angle).readU32() % 360) : null;
      const area = this.#attempt(() => n.LogicProjectileData__getSpawnAreaEffect(data));
      const hitRadius = radius > 0 ? radius * 1.05 : speed <= 800 ? 520 : speed >= 1400 && speed <= 1600 ? 320 : speed > 3500 ? 350 : 240;
      this.#shots.set(id, {
        id,
        pointer,
        data,
        ...position,
        spawnX: position.x,
        spawnY: position.y,
        name: this.#dataName(data),
        speed,
        radius,
        hitRadius,
        rendering,
        angle,
        targetX: this.#attempt(() => n.LogicProjectileClient_getTargetX(pointer), 0),
        targetY: this.#attempt(() => n.LogicProjectileClient_getTargetY(pointer), 0),
        indirect: data.add(offsets.Projectile_isIndirect).readU32() !== 0,
        isBeam: this.#attempt(() => n.LogicProjectileData__isBeam(data), false),
        ownerTeam: pointer.add(offsets.LogicProjectileClient_ownerTeam).readU32(),
        ownerIndex: this.#attempt(
          () => pointer.add(offsets.LogicGameObjectClient_ownerIndex).readS32(),
          -1
        ),
        spawnAreaRadius: valid(area) ? this.#attempt(() => n.AreaEffectData__getRadius(area), 0) : 0,
        spawnAreaActiveTime: valid(area) ? this.#attempt(() => n.AreaEffectData__getActiveTimeMs(area), 0) : 0,
        spawnedAt: now,
        seenAt: now,
        time: now,
        sampled: false,
        vx: angle === null ? 0 : Math.cos(angle * Math.PI / 180) * speed,
        vy: angle === null ? 0 : Math.sin(angle * Math.PI / 180) * speed
      });
    }
    destroy(pointer) {
      const id = this.#native.LogicGameObjectClient_getGlobalID(pointer), shot = this.#shots.get(id);
      if (shot && this.#destroyed.length < 16) this.#destroyed.push({ ...shot });
      this.#shots.delete(id);
    }
    #updateShots(now, self, friendly) {
      const result = [];
      for (const [id, shot] of this.#shots) {
        if (now - shot.seenAt > 800) {
          this.#shots.delete(id);
          continue;
        }
        const updated = this.#attempt(() => {
          const position = this.#position(shot.pointer), dt = (now - shot.time) / 1e3;
          const dx = position.x - shot.x, dy = position.y - shot.y;
          if (dt > 2e-3 && dt < 0.3 && dx * dx + dy * dy >= 16) {
            const alpha = shot.sampled ? 0.4 : 1;
            shot.vx = shot.vx * (1 - alpha) + dx / dt * alpha;
            shot.vy = shot.vy * (1 - alpha) + dy / dt * alpha;
            shot.sampled = true;
          }
          if (!shot.targetX && !shot.targetY) {
            shot.targetX = this.#native.LogicProjectileClient_getTargetX(shot.pointer);
            shot.targetY = this.#native.LogicProjectileClient_getTargetY(shot.pointer);
          }
          if (!shot.sampled && !shot.vx && !shot.vy) {
            const dx2 = shot.targetX - position.x, dy2 = shot.targetY - position.y, length = Math.hypot(dx2, dy2);
            if (length > 0) {
              shot.vx = dx2 / length * shot.speed;
              shot.vy = dy2 / length * shot.speed;
            }
          }
          Object.assign(shot, position, { time: now });
          const owner = shot.ownerIndex < 0 ? null : shot.ownerIndex === self.playerIndex ? self : this.#characters.get(shot.ownerIndex);
          shot.ownerName = owner?.name;
          shot.ownerX = owner?.x;
          shot.ownerY = owner?.y;
          if (shot.name && !this.#ranges.has(shot.name) && owner?.pointer)
            this.#harvest(owner.pointer, true);
          shot.castRange = this.#ranges.get(shot.name) ?? 0;
          return true;
        }, false);
        if (!updated) {
          this.#shots.delete(id);
          continue;
        }
        if (shot.ownerTeam !== self.team && !friendly.has(shot.ownerIndex)) result.push({ ...shot });
      }
      return result;
    }
    scan(battle, now, projectiles = false, onError = () => {
    }) {
      if (!valid(battle)) {
        this.reset();
        this.#battle = null;
        return null;
      }
      if (!this.#battle?.equals(battle)) {
        this.reset();
        this.#battle = battle;
      }
      this.snapshot = null;
      const n = this.#native, own = n.LogicBattleModeClient_getOwnCharacter(battle);
      if (!valid(own)) return null;
      const ownData = n.LogicGameObjectClient_getData(own);
      if (!valid(ownData)) return null;
      const self = this.#character(own, ownData, true);
      self.team = n.LogicBattleModeClient_getOwnPlayerTeam(battle);
      self.playerIndex = this.#attempt(
        () => n.LogicBattleModeClient__getOwnPlayerIndex(battle),
        self.playerIndex
      );
      const speed = self.speed + this.#attempt(() => own.add(offsets.LogicCharacterClientOwn_speedBuff).readS32(), 0);
      self.speed = speed >= 300 && speed <= 3e3 ? speed : 720;
      self.carrying = this.#attempt(
        () => valid(n.LogicCharacterClient__getLinkedCarryable(own, battle)),
        false
      );
      const projectile = valid(self.weapon) ? this.#attempt(() => n.LogicSkillData__getProjectileData(self.weapon, 0)) : null;
      self.indirect = valid(projectile) && projectile.add(offsets.Projectile_isIndirect).readU32() !== 0;
      const enemies = [], friendly = this.#friendly;
      if (self.playerIndex >= 0) friendly.add(self.playerIndex);
      const manager = battle.add(offsets.BattleMode_objectManagerPtr).readPointer();
      if (valid(manager)) {
        const count = manager.add(offsets.ObjectManager_count).readU32(), objects = manager.add(offsets.ObjectManager_objectsArray).readPointer();
        if (count > 1200) throw new Error("Invalid object count");
        if (valid(objects))
          for (const pointer of pointerArray(objects, count)) {
            try {
              if (!valid(pointer) || pointer.equals(own)) continue;
              const data = n.LogicGameObjectClient_getData(pointer);
              if (!valid(data)) continue;
              const team = pointer.add(offsets.GameObj_team).readU32();
              if (data.readPointer().equals(this.#base.add(offsets.VTABLE_PROJECTILE_DATA))) {
                if (projectiles && team !== self.team) this.capture(pointer, data, now);
              } else if (team === self.team) {
                const index = pointer.add(offsets.LogicGameObjectClient_ownerIndex).readS32();
                if (index >= 0) friendly.add(index);
              } else {
                const enemy = this.#character(pointer, data);
                if (enemy) enemies.push(enemy);
              }
            } catch (error) {
              onError(error);
            }
          }
      }
      const shots = projectiles ? this.#updateShots(now, self, friendly) : [];
      if (!projectiles) this.#shots.clear();
      const active = /* @__PURE__ */ new Set([self.id, ...enemies.map((enemy) => enemy.id)]);
      for (const id of this.#names.keys()) if (!active.has(id)) this.#names.delete(id);
      const indices = /* @__PURE__ */ new Set([
        self.playerIndex,
        ...enemies.map((enemy) => enemy.playerIndex),
        ...shots.map((shot) => shot.ownerIndex)
      ]);
      for (const index of this.#characters.keys())
        if (!indices.has(index)) this.#characters.delete(index);
      this.snapshot = {
        battle,
        self,
        enemies,
        projectiles: shots,
        destroyed: this.#destroyed.splice(0),
        time: now,
        generation: this.generation
      };
      return this.snapshot;
    }
    refreshGrid(battle, now) {
      if (!this.#dirty || now - this.#gridAttempt < 2e3) return;
      this.#gridAttempt = now;
      const map = this.#native.LogicBattleModeClient__getTileMap(battle);
      if (!valid(map)) return;
      const width = map.add(offsets.TileMap_Width).readS32(), height = map.add(offsets.TileMap_Height).readS32();
      if (width < 1 || height < 1 || width > 120 || height > 120)
        throw new Error("Invalid tile map dimensions");
      const array = map.add(offsets.TileMap_TilesArray).readPointer();
      if (!valid(array)) return;
      const cells = new Uint8Array(width * height), types = /* @__PURE__ */ new Map();
      for (let i = 0; i < cells.length; i++) {
        const tile = array.add(i * 8).readPointer();
        if (!valid(tile)) continue;
        const type = tile.readPointer();
        if (!valid(type)) continue;
        const key = type.toString();
        if (!types.has(key))
          types.set(
            key,
            (type.add(offsets.TileTypeData_BlocksMovement).readU8() ? 1 : 0) | (type.add(offsets.TileTypeData_BlocksProjectiles).readU8() ? 2 : 0)
          );
        cells[i] = types.get(key);
      }
      this.grid = { width, height, cells };
      this.#dirty = false;
    }
  };

  // agent/math/aim.js
  function predictAim(origin, target, shot, amount = 65) {
    let x = target.x, y = target.y;
    if (shot.live && shot.speed > 0 && amount > 0 && target.motionSpeed > 0 && target.speed > 0) {
      let time = Math.hypot(x - origin.x, y - origin.y) / shot.speed;
      if (target.motionSpeed * time > target.radius + shot.radius) {
        for (let pass = 0; pass < 3; pass++) {
          time = Math.min(1.15, Math.hypot(x - origin.x, y - origin.y) / shot.speed);
          x = target.x + target.vx * time * amount / 100;
          y = target.y + target.vy * time * amount / 100;
        }
      }
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      x = target.x;
      y = target.y;
    }
    const distance = Math.hypot(x - origin.x, y - origin.y), maximum = shot.range + target.radius;
    if (shot.range > 0 && distance > maximum && distance > 1) {
      x = origin.x + (x - origin.x) * maximum / distance;
      y = origin.y + (y - origin.y) * maximum / distance;
    }
    return { x: Math.round(x), y: Math.round(y) };
  }

  // agent/math/geometry.js
  var distanceSquared = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
  function closestApproach(position, velocity, horizon) {
    const speedSquared = velocity.x ** 2 + velocity.y ** 2;
    const time = speedSquared > 0 ? Math.max(
      0,
      Math.min(horizon, -(position.x * velocity.x + position.y * velocity.y) / speedSquared)
    ) : 0;
    return Math.hypot(position.x + velocity.x * time, position.y + velocity.y * time);
  }
  function clearSegment(grid, start, end, mask, size = 300) {
    if (!grid) return false;
    let x = Math.floor(start.x / size), y = Math.floor(start.y / size);
    const endX = Math.floor(end.x / size), endY = Math.floor(end.y / size);
    const blocked2 = (tx, ty) => tx < 0 || ty < 0 || tx >= grid.width || ty >= grid.height || (grid.cells[ty * grid.width + tx] & mask) !== 0;
    const dx = end.x - start.x, dy = end.y - start.y;
    const stepX = Math.sign(dx), stepY = Math.sign(dy);
    const deltaX = dx === 0 ? Infinity : size / Math.abs(dx);
    const deltaY = dy === 0 ? Infinity : size / Math.abs(dy);
    let nextX = dx === 0 ? Infinity : ((x + (stepX > 0 ? 1 : 0)) * size - start.x) / dx;
    let nextY = dy === 0 ? Infinity : ((y + (stepY > 0 ? 1 : 0)) * size - start.y) / dy;
    for (let i = 0; i <= grid.width + grid.height; i++) {
      if (blocked2(x, y)) return false;
      if (x === endX && y === endY) return true;
      if (nextX === nextY) {
        if (blocked2(x + stepX, y) || blocked2(x, y + stepY)) return false;
        x += stepX;
        y += stepY;
        nextX += deltaX;
        nextY += deltaY;
      } else if (nextX < nextY) {
        x += stepX;
        nextX += deltaX;
      } else {
        y += stepY;
        nextY += deltaY;
      }
    }
    return false;
  }

  // agent/math/walls.js
  var sight = (grid, a, b) => !grid || clearSegment(grid, a, b, 2);
  function tileBlocked(grid, x, y, mask) {
    const column = Math.trunc(x / 300), row = Math.trunc(y / 300);
    return column >= 0 && row >= 0 && column < grid.width && row < grid.height && !!(grid.cells[row * grid.width + column] & mask);
  }
  function blocked(grid, point, radius = 0, mask = 1) {
    if (!grid) return false;
    return tileBlocked(grid, point.x, point.y, mask) || radius > 0 && (tileBlocked(grid, point.x + radius, point.y, mask) || tileBlocked(grid, point.x - radius, point.y, mask) || tileBlocked(grid, point.x, point.y + radius, mask) || tileBlocked(grid, point.x, point.y - radius, mask));
  }
  function trace(grid, origin, direction, distance, radius = 0, mask = 1) {
    if (!grid || distance <= 0) return distance;
    for (let step = 40; ; step += 40) {
      const at = Math.min(step, distance);
      const point = { x: origin.x + direction.x * at, y: origin.y + direction.y * at };
      if (point.x < 0 || point.y < 0 || point.x >= grid.width * 300 || point.y >= grid.height * 300 || blocked(grid, point, radius, mask))
        return Math.max(0, at - 75);
      if (at === distance) return distance;
    }
  }
  function clampPoint(grid, point) {
    return {
      x: Math.round(grid ? Math.max(0, Math.min(grid.width * 300 - 1, point.x)) : point.x),
      y: Math.round(grid ? Math.max(0, Math.min(grid.height * 300 - 1, point.y)) : point.y)
    };
  }

  // agent/native/combat.js
  var Combat = class {
    #context;
    #motions = /* @__PURE__ */ new Map();
    #generation = -1;
    #cacheAt = -Infinity;
    #hyper = -1;
    #owner = null;
    #shots = [];
    #intervals = /* @__PURE__ */ new Map();
    constructor(context) {
      this.#context = context;
    }
    reset() {
      this.#owner = null;
      this.#motions.clear();
      this.#cacheAt = -Infinity;
      this.#shots = [];
      this.#intervals.clear();
    }
    update(snapshot) {
      if (snapshot.generation !== this.#generation) {
        this.reset();
        this.#generation = snapshot.generation;
      }
      const live = /* @__PURE__ */ new Set();
      for (const enemy of snapshot.enemies) {
        live.add(enemy.id);
        let row = this.#motions.get(enemy.id);
        if (!row) row = { x: enemy.x, y: enemy.y, time: snapshot.time, vx: 0, vy: 0, motionSpeed: 0 };
        const elapsed = snapshot.time - row.time;
        if (elapsed >= 80) {
          const dx = enemy.x - row.x, dy = enemy.y - row.y, distance = Math.hypot(dx, dy);
          row.motionSpeed = distance >= 40 && enemy.speed > 0 ? Math.min(distance * 1e3 / elapsed, enemy.speed * 1.35) : 0;
          row.vx = distance > 0 ? dx / distance * row.motionSpeed : 0;
          row.vy = distance > 0 ? dy / distance * row.motionSpeed : 0;
          row.x = enemy.x;
          row.y = enemy.y;
          row.time = snapshot.time;
        }
        this.#motions.set(enemy.id, row);
      }
      for (const id of this.#motions.keys()) if (!live.has(id)) this.#motions.delete(id);
      this.#refresh(snapshot);
    }
    #shot(data, client, kind) {
      const n = this.#context.native;
      if (!valid(data))
        return {
          client,
          data,
          kind,
          range: 0,
          speed: 4e3,
          radius: 300,
          live: false,
          indirect: false,
          skip: false
        };
      const name = readString(n.LogicData_getName(data), 64);
      const projectile = n.LogicSkillData__getProjectileData(data, 0);
      const speed = valid(projectile) ? n.LogicProjectileData_getSpeed(projectile) : 0;
      return {
        data,
        client,
        kind,
        name,
        skip: skipSkills.includes(name),
        range: n.LogicSkillData__getCastingRange(data) * 100,
        speed: speed > 0 ? speed : 4e3,
        live: speed > 0,
        radius: valid(projectile) ? n.LogicProjectileData_getRadius(projectile) || 300 : 300,
        indirect: valid(projectile) ? projectile.add(offsets.Projectile_isIndirect).readU32() !== 0 : !!this.#context.world.snapshot?.self.indirect
      };
    }
    #refresh(snapshot) {
      const own = snapshot.self.pointer, n = this.#context.native;
      const hyper = own.add(offsets.LogicCharacterClient_hyperActive).readU8() ? 1 : 0;
      if (this.#owner?.equals(own) && snapshot.time - this.#cacheAt < 250 && hyper === this.#hyper && this.#shots.length)
        return;
      this.#shots = [0, 1, 2].map((slot) => {
        const kind = ["attack", "super", "gadget"][slot];
        let client = null;
        try {
          client = n.LogicCharacterClient__getSkillAt(own, slot);
          if (slot === 2 && !valid(client)) client = n.LogicCharacterClient__getSkillAt(own, 5);
          const data = slot === 0 && valid(snapshot.self.weapon) ? snapshot.self.weapon : valid(client) ? n.LogicSkillClient__getData(client, hyper) : null;
          return this.#shot(data, client, kind);
        } catch (error) {
          this.#context.log.error(`combat ${kind}`, error);
          return { ...this.#shot(null, client, kind), skip: true };
        }
      });
      this.#owner = own;
      this.#cacheAt = snapshot.time;
      this.#hyper = hyper;
    }
    shotFor(client) {
      return this.#shots.find(
        (shot) => valid(client) && valid(shot.client) && shot.client.equals(client)
      ) ?? this.#shots[0];
    }
    attack() {
      return this.#shots[0];
    }
    aimPoint(enemy, speed) {
      const snapshot = this.#context.world.snapshot, shot = { ...this.attack() };
      if (speed > 0) {
        shot.speed = speed;
        shot.live = true;
      }
      const motion = this.#motions.get(enemy.id) ?? { vx: 0, vy: 0, motionSpeed: 0 };
      return predictAim(
        snapshot.self,
        { ...enemy, vx: motion.vx, vy: motion.vy, motionSpeed: motion.motionSpeed },
        shot,
        lead[canonicalName(snapshot.self.name)] ?? 65
      );
    }
    select(shot, config) {
      const snapshot = this.#context.world.snapshot;
      if (!snapshot || !shot || shot.skip) return null;
      let enemy = null, bestRank = Infinity, bestDistance = Infinity;
      for (const candidate of snapshot.enemies) {
        const rank = candidate.kind === "spawnable" ? 1 : 0;
        if (rank ? !config.allowSpawnables : !config.allowPlayers) continue;
        const distance = distanceSquared(snapshot.self, candidate);
        if (rank > bestRank || rank === bestRank && distance >= bestDistance) continue;
        if (shot.range > 0 && distance > (shot.range + candidate.radius) ** 2) continue;
        if (!shot.indirect && !snapshot.self.indirect && !sight(this.#context.world.grid, snapshot.self, candidate))
          continue;
        enemy = candidate;
        bestRank = rank;
        bestDistance = distance;
      }
      if (!enemy) return null;
      const motion = this.#motions.get(enemy.id) ?? { vx: 0, vy: 0, motionSpeed: 0 };
      const point = predictAim(
        snapshot.self,
        { ...enemy, vx: motion.vx, vy: motion.vy, motionSpeed: motion.motionSpeed },
        shot,
        lead[canonicalName(snapshot.self.name)] ?? 65
      );
      return { ...point, enemy };
    }
    interval(self) {
      const key = self.name ?? self.data.toString();
      if (!this.#intervals.has(key)) {
        const value = valid(self.weapon) ? this.#context.native.LogicSkillData__getMsBetweenAttacks(self.weapon) : 0;
        this.#intervals.set(key, value > 0 && value < 1e4 ? value : 1e3);
      }
      return this.#intervals.get(key);
    }
    ready(self, slot = 0) {
      const n = this.#context.native, skill = n.LogicCharacterClient__getSkillAt(self.pointer, slot);
      return !valid(skill) || !!n.LogicSkillClient__canActivate(skill, ptr(0), self.pointer);
    }
    fire(snapshot, point, enemy) {
      const c = this.#context;
      if (!valid(c.screen) || !this.ready(snapshot.self)) return false;
      c.screen.add(offsets.BattleScreen_aimX).writeS32(point.x);
      c.screen.add(offsets.BattleScreen_aimY).writeS32(point.y);
      c.screen.add(offsets.BattleScreen_aimTargetId).writeU32(enemy.id);
      c.native.BattleScreen_fireWrapperFn(c.screen, snapshot.self.pointer);
      return true;
    }
    cast(snapshot, slot, point) {
      const c = this.#context, n = c.native, client = n.LogicCharacterClient__getSkillAt(snapshot.self.pointer, slot);
      if (!valid(client)) return false;
      let data = n.LogicSkillClient__getData(
        client,
        snapshot.self.pointer.add(offsets.LogicCharacterClient_hyperActive).readU8() ? 1 : 0
      );
      if (!valid(data)) return false;
      if (n.LogicSkillData__getBehaviour(data) === 3) {
        const linked = n.LogicSkillData__getLinkedSkill(data);
        if (valid(linked)) data = linked;
      }
      const kind = data.add(offsets.LogicSkillData_kind).readS32();
      if (kind < 2 || kind > 5) return false;
      const command = c.base.add(offsets.SkillCommandTypeTable).add((kind - 2) * 4).readU32();
      if (!command) return false;
      return c.input(snapshot.battle, command, (input) => {
        input.add(offsets.ClientInput_x).writeS32(point.x - snapshot.self.x | 0);
        input.add(offsets.ClientInput_y).writeS32(point.y - snapshot.self.y | 0);
        input.add(offsets.ClientInput_skillData).writePointer(data);
      });
    }
    skillSpeed(self, slot) {
      const n = this.#context.native, client = n.LogicCharacterClient__getSkillAt(self.pointer, slot);
      if (!valid(client)) return 0;
      let data = n.LogicSkillClient__getData(
        client,
        self.pointer.add(offsets.LogicCharacterClient_hyperActive).readU8() ? 1 : 0
      );
      if (!valid(data)) return 0;
      if (n.LogicSkillData__getBehaviour(data) === 3) {
        const linked = n.LogicSkillData__getLinkedSkill(data);
        if (valid(linked)) data = linked;
      }
      const projectile = n.LogicSkillData__getProjectileData(data, 0);
      return valid(projectile) ? n.LogicProjectileData_getSpeed(projectile) : 0;
    }
  };
  var TargetTracker = class {
    #id = null;
    reset() {
      this.#id = null;
    }
    pick(context, snapshot, rangeCheck = true) {
      const range = snapshot.self.range;
      if (range <= 0) return null;
      const reachable = (enemy, sticky) => !context.native.LogicCharacterClient__isImmuneOrUntargetable(enemy.pointer) && (!rangeCheck || distanceSquared(snapshot.self, enemy) < (range + (sticky ? 200 : 0)) ** 2) && (snapshot.self.indirect || sight(context.world.grid, snapshot.self, enemy));
      let target = snapshot.enemies.find((enemy) => enemy.id === this.#id && reachable(enemy, true));
      if (!target) {
        let bestDistance = Infinity;
        for (const enemy of snapshot.enemies) {
          const distance = distanceSquared(snapshot.self, enemy);
          if (distance >= bestDistance || !reachable(enemy, false)) continue;
          target = enemy;
          bestDistance = distance;
        }
      }
      this.#id = target?.id ?? null;
      return target ?? null;
    }
  };

  // agent/native/egl.js
  var pinnedCallbacks = /* @__PURE__ */ new Set();
  function decodeGot(plt) {
    const page = plt.readU32(), load = plt.add(4).readU32();
    if ((page >>> 24 & 159) !== 144) return null;
    const immediate = (page >>> 5 & 524287) << 2 | page >>> 29 & 3;
    const signed = immediate & 1048576 ? immediate - 2097152 : immediate;
    return plt.and(ptr("0xfffffffffffff000")).add(signed * 4096 + (load >>> 10 & 4095) * 8);
  }
  function replaceImport(address, dispatch, log2) {
    const engine = findModule("libg.so");
    if (!engine) return null;
    let entry;
    try {
      entry = engine.enumerateImports?.().find((entry2) => entry2.name === "eglSwapBuffers");
    } catch (error) {
      log2.error("EGL imports", error);
    }
    let slot = null;
    try {
      const candidate = entry && decodeGot(entry.address);
      if (candidate?.readPointer().equals(address)) slot = candidate;
    } catch {
    }
    if (!slot) {
      const bytes = Memory.alloc(8);
      bytes.writePointer(address);
      const pattern = Array.from(
        new Uint8Array(bytes.readByteArray(8)),
        (byte) => byte.toString(16).padStart(2, "0")
      ).join(" ");
      for (const protection2 of ["r--", "rw-"]) {
        for (const range of Process.enumerateRanges(protection2)) {
          if (range.base.compare(engine.base) < 0 || range.base.compare(engine.base.add(engine.size)) >= 0)
            continue;
          slot = Memory.scanSync(range.base, range.size, pattern)[0]?.address;
          if (slot) break;
        }
        if (slot) break;
      }
    }
    if (!slot) return null;
    const original = new NativeFunction(address, "uint", ["pointer", "pointer"]);
    const callback = new NativeCallback(
      (display, surface) => {
        dispatch(display, surface);
        return original(display, surface);
      },
      "uint",
      ["pointer", "pointer"]
    );
    const protection = Process.findRangeByAddress(slot)?.protection ?? "r--";
    const writable = () => {
      if (!Memory.protect(slot, 8, "rw-")) throw new Error("Cannot write the EGL import");
    };
    const restoreProtection = () => {
      try {
        if (!Memory.protect(slot, 8, protection))
          throw new Error("Cannot restore EGL import protection");
      } catch (error) {
        log2.error("EGL protection", error);
      }
    };
    writable();
    try {
      slot.writePointer(callback);
      pinnedCallbacks.add(callback);
    } finally {
      restoreProtection();
    }
    return () => {
      if (slot.readPointer().equals(callback)) {
        writable();
        try {
          slot.writePointer(address);
          pinnedCallbacks.delete(callback);
        } finally {
          restoreProtection();
        }
      } else pinnedCallbacks.delete(callback);
    };
  }
  function createEgl(resources, log2) {
    const listeners = /* @__PURE__ */ new Set();
    let detach = null, swapInterval = null, getContext = null, closed = false;
    const dispatch = (display, surface) => {
      if (closed) return;
      for (const callback of listeners) {
        try {
          callback(display, surface);
        } catch (error) {
          log2.error("EGL callback", error);
        }
      }
    };
    function install() {
      if (detach || closed || !listeners.size) return;
      const address = findExport("eglSwapBuffers");
      if (!address) return;
      try {
        const listener = Interceptor.attach(address, {
          onEnter(args) {
            dispatch(args[0], args[1]);
          }
        });
        detach = () => listener.detach();
      } catch (error) {
        detach = replaceImport(address, dispatch, log2);
        if (!detach) log2.error("EGL hook", error);
      }
    }
    resources.interval(log2.guard("EGL load", install), 250);
    resources.own(() => {
      closed = true;
      try {
        detach?.();
      } finally {
        listeners.clear();
      }
    });
    return {
      subscribe(owner, callback) {
        owner.own(() => listeners.delete(callback));
        listeners.add(callback);
        install();
      },
      context() {
        if (!getContext) {
          const address = findExport("eglGetCurrentContext");
          if (!address) return null;
          getContext = new NativeFunction(address, "pointer", []);
        }
        return getContext();
      },
      interval(display, value) {
        if (!valid(display)) return false;
        if (!swapInterval) {
          const address = findExport("eglSwapInterval");
          if (!address) return false;
          swapInterval = new NativeFunction(address, "int", ["pointer", "int"]);
        }
        return !!swapInterval(display, value);
      }
    };
  }

  // agent/native/ui.js
  function createSpectators(context) {
    const states = /* @__PURE__ */ new Map();
    let lastKey = null;
    return {
      set(name, value) {
        if (value) states.set(name, value);
        else states.delete(name);
        if (!states.size) lastKey = null;
      },
      update(screen) {
        const config = states.get("brawltv") ?? states.get("spec");
        if (!config || !valid(screen)) return;
        const widget = screen.add(offsets.BattleScreen_spectateWidget).readPointer();
        const field = screen.add(offsets.BattleScreen_spectateTextField).readPointer();
        if (!valid(widget) || !valid(field)) return;
        widget.add(offsets.DisplayObject_visible).writeU8(1);
        const key = `${context.battleVersion}:${field}:${config.count}`;
        if (key !== lastKey) {
          withString(
            context.native,
            String(config.count),
            (value) => context.native.TextField_setText(field, value)
          );
          lastKey = key;
        }
        context.native.MovieClip__gotoAndStopFrameIndex(widget, states.has("brawltv") ? 1 : 0);
      }
    };
  }
  function fieldKind(base, field) {
    if (!valid(field)) return null;
    const table = field.readPointer();
    if (table.equals(base.add(offsets.VTABLE_TEXT_FIELD))) return "plain";
    if (table.equals(base.add(offsets.VTABLE_DECORATED_TEXT_FIELD)) && field.add(offsets.DecoratedTextField_marker).readU32() === 726355)
      return "decorated";
    return null;
  }
  function scene(context) {
    const stage = context.base.add(offsets.StageInstanceGlobalPtr).readPointer();
    if (!valid(stage)) return [];
    const root = stage.add(offsets.Stage_spriteContainer).readPointer();
    const queue = [{ pointer: root, depth: 0 }], seen = /* @__PURE__ */ new Set(), result = [];
    for (let index = 0; index < queue.length && index < 8192; index++) {
      const { pointer, depth } = queue[index];
      if (!valid(pointer) || depth > 16 || seen.has(pointer.toString())) continue;
      seen.add(pointer.toString());
      try {
        const kind = fieldKind(context.base, pointer);
        result.push({
          pointer,
          kind,
          text: kind ? readString(pointer.add(offsets.DecoratedTextField_text)) : null
        });
        if (kind) continue;
        const count = pointer.add(offsets.Sprite_childCount).readU16();
        if (!count || count > 512) continue;
        const children = pointer.add(offsets.Sprite_childArray).readPointer();
        if (!valid(children)) continue;
        for (let i = 0; i < count && queue.length < 8192; i++)
          queue.push({ pointer: children.add(i * 8).readPointer(), depth: depth + 1 });
      } catch (error) {
        context.log.error("UI scene", error);
      }
    }
    return result;
  }
  function createFpsLabel(context) {
    let container = null, textField = null, stageAtBuild = null, last = null;
    const n = context.native, file = Memory.allocUtf8String("sc/ui.sc"), fieldName = Memory.allocUtf8String("txt");
    return {
      show(text, x, y) {
        const stage = context.base.add(offsets.StageInstanceGlobalPtr).readPointer();
        if (!valid(stage)) return false;
        if (!stageAtBuild?.equals(stage)) {
          container = textField = null;
          last = null;
          stageAtBuild = stage;
        }
        if (!container) {
          if (!valid(n.ResourceManager__isResourceLoaded(file, 0))) return false;
          const node = n.operator_new(208);
          if (!valid(node)) throw new Error("FPS container allocation failed");
          withString(
            n,
            "sc/ui.sc",
            (name) => withString(
              n,
              "damage_number",
              (exportName) => n.DropGUIContainer__ctorFromExport(node, name, exportName)
            )
          );
          const clip = node.add(offsets.DropGUIContainer_movieClip).readPointer();
          if (!valid(clip)) throw new Error("FPS movie clip missing");
          const field = n.MovieClip__getTextFieldByName(clip, fieldName);
          if (!valid(field)) throw new Error("FPS text field missing");
          clip.add(offsets.DisplayObject_visible).writeU8(1);
          node.add(offsets.DisplayObject_scaleX).writeFloat(1.4);
          node.add(offsets.DisplayObject_scaleY).writeFloat(1.4);
          n.Stage_addChild(stage, node);
          container = node;
          textField = field;
        }
        container.add(offsets.DisplayObject_x).writeFloat(x);
        container.add(offsets.DisplayObject_y).writeFloat(y);
        container.add(offsets.DisplayObject_visible).writeU8(1);
        if (last !== text) {
          withString(n, text, (value) => n.TextField_setText(textField, value));
          last = text;
        }
        return true;
      },
      hide() {
        const stage = context.base.add(offsets.StageInstanceGlobalPtr).readPointer();
        if (container && stageAtBuild?.equals(stage))
          container.add(offsets.DisplayObject_visible).writeU8(0);
        last = null;
      },
      dispose() {
        const stage = context.base.add(offsets.StageInstanceGlobalPtr).readPointer();
        if (container && stageAtBuild?.equals(stage)) n.DisplayObject__removeFromParent(container);
        container = textField = stageAtBuild = null;
      }
    };
  }

  // agent/runtime/session.js
  async function openSession(resources, log2) {
    const module = await waitForEngine(resources);
    const base = module.base;
    const native = createBindings(base);
    const world = new World(base, native);
    const ticks = /* @__PURE__ */ new Map();
    let orderedTicks = [], scanning = false;
    const orderTicks = () => {
      orderedTicks = [...ticks.values()].sort((a, b) => a.priority - b.priority);
    };
    const frames = /* @__PURE__ */ new Map();
    let lastBattle = null;
    const context = {
      base,
      native,
      world,
      log: log2,
      input: createInput(base, native),
      screen: null,
      screenAt: 0,
      projectileUsers: 0,
      combatUsers: 0,
      worldUsers: 0,
      battleVersion: 0,
      useWorld(owner, { projectiles = false, combat = false } = {}) {
        owner.own(() => {
          context.worldUsers--;
          if (projectiles) context.projectileUsers--;
          if (combat && --context.combatUsers === 0) context.combat.reset();
        });
        context.worldUsers++;
        if (projectiles) context.projectileUsers++;
        if (combat) context.combatUsers++;
      },
      subscribe(owner, callback, options = {}) {
        const { priority = 50, label = "feature tick" } = options;
        context.useWorld(owner, options);
        owner.own(() => {
          ticks.delete(callback);
          orderTicks();
        });
        ticks.set(callback, { callback, priority, label });
        orderTicks();
      },
      frame(owner, callback, label = "frame callback") {
        owner.own(() => frames.delete(callback));
        frames.set(callback, label);
      },
      hook(owner, name, callbacks) {
        const guarded = Object.fromEntries(
          Object.entries(callbacks).map(([phase, callback]) => [
            phase,
            log2.guard(`${name}.${phase}`, callback)
          ])
        );
        return owner.attach(base.add(offsets[name]), guarded);
      },
      fresh() {
        return world.snapshot && Date.now() - world.snapshot.time < 200;
      }
    };
    context.combat = new Combat(context);
    context.egl = createEgl(resources, log2);
    context.spectators = createSpectators(context);
    context.hook(resources, "GameMain__update", {
      onEnter() {
        const now = Date.now();
        for (const [callback, label] of frames) {
          try {
            callback(now);
          } catch (error) {
            log2.error(label, error);
          }
        }
      }
    });
    context.hook(resources, "LogicProjectileClient_ctor", {
      onEnter(args) {
        this.projectile = args[0];
        this.data = args[1];
      },
      onLeave() {
        if (context.projectileUsers) world.capture(this.projectile, this.data);
      }
    });
    context.hook(resources, "LogicProjectileClient_destruct", {
      onEnter(args) {
        if (context.projectileUsers) world.destroy(args[0]);
      }
    });
    context.hook(resources, "BattleScreen__update", {
      onEnter(args) {
        if (!valid(args[0])) return;
        this.screen = args[0];
        context.screen = args[0];
        context.screenAt = Date.now();
      },
      onLeave() {
        context.spectators.update(this.screen);
      }
    });
    context.hook(resources, "LogicTile__setData", {
      onLeave() {
        world.invalidateGrid();
      }
    });
    context.hook(resources, "LogicBattleModeClient_update", {
      onEnter(args) {
        if (!lastBattle?.equals(args[0])) {
          lastBattle = args[0];
          context.battleVersion++;
          context.lastAttackTick = null;
          log2.reset();
        }
        if (!context.worldUsers) {
          if (scanning) {
            world.reset();
            context.combat.reset();
            scanning = false;
          }
          return;
        }
        scanning = true;
        const now = Date.now();
        const snapshot = world.scan(
          args[0],
          now,
          context.projectileUsers > 0,
          (error) => log2.error("object scan", error)
        );
        if (!snapshot) return;
        try {
          if (context.combatUsers) context.combat.update(snapshot);
        } catch (error) {
          log2.error("combat scan", error);
        }
        try {
          world.refreshGrid(args[0], now);
        } catch (error) {
          log2.error("tile map", error);
        }
        for (const { callback, label } of orderedTicks) {
          if (!ticks.has(callback)) continue;
          try {
            callback(snapshot);
          } catch (error) {
            log2.error(label, error);
          }
        }
      }
    });
    resources.own(() => {
      context.fpsLabel?.dispose();
      world.reset();
      context.screen = null;
    });
    log2.info("Agent started", { base: String(base), arch: Process.arch });
    return context;
  }

  // agent/runtime/options.js
  var boolean = (fallback) => ({
    default: fallback,
    valid: (value) => typeof value === "boolean"
  });
  function compatibleOptions(schema) {
    return (patch, previous = {}) => {
      const input = patch && typeof patch === "object" ? patch : {};
      const result = {};
      for (const [key, rule] of Object.entries(schema)) {
        result[key] = previous[key] ?? rule.default;
        if (Object.hasOwn(input, key) && rule.valid(input[key]))
          result[key] = rule.convert ? rule.convert(input[key]) : input[key];
        if (Array.isArray(result[key])) result[key] = Object.freeze([...result[key]]);
      }
      return Object.freeze(result);
    };
  }
  var bounded = (fallback, min, max, integer = false) => ({
    default: fallback,
    valid: (value) => typeof value === "number" && Number.isFinite(value),
    convert: (value) => Math.max(min, Math.min(max, integer ? value | 0 : value))
  });
  var names = () => ({
    default: [],
    valid: Array.isArray,
    convert: (value) => value.map(canonicalName).filter(Boolean)
  });

  // agent/features/combat.js
  var aimbot = {
    options: compatibleOptions({
      onManualAim: boolean(true),
      onAutoshoot: boolean(true),
      useSuper: boolean(true),
      allowGadget: boolean(true),
      allowPlayers: boolean(true),
      allowSpawnables: boolean(true),
      superBrawlers: names()
    }),
    create(context, resources, initial) {
      let config = initial;
      context.useWorld(resources, { combat: true });
      context.hook(resources, "BattleScreen_activateSkill", {
        onEnter(args) {
          if (!context.fresh() || context.world.snapshot.self.carrying) return;
          const shot = context.combat.shotFor(args[4]);
          if (!shot || shot.skip) return;
          if (shot.kind === "super" && (!config.useSuper || config.superBrawlers.length && !config.superBrawlers.includes(canonicalName(context.world.snapshot.self.name))))
            return;
          if (shot.kind === "gadget" && !config.allowGadget) return;
          const manual = args[6].toInt32() === 0;
          if (shot.kind === "attack" && (manual ? !config.onManualAim : !config.onAutoshoot)) return;
          if (shot.kind === "super" && !config.onManualAim && !config.onAutoshoot) return;
          const target = context.combat.select(shot, config);
          if (target) {
            args[1] = ptr(target.x);
            args[2] = ptr(target.y);
          }
        }
      });
      context.hook(resources, "BattleScreen_getClosestTargetForAutoshoot", {
        onLeave(result) {
          if (!config.onAutoshoot || !context.fresh() || context.world.snapshot.self.carrying) return;
          const target = context.combat.select(context.combat.attack(), config);
          if (target) result.replace(target.enemy.pointer);
        }
      });
      return {
        configure(next) {
          config = next;
        }
      };
    }
  };
  function shooting(heldOnly) {
    return {
      options: compatibleOptions(
        heldOnly ? {
          aim: boolean(true),
          rangeCheck: boolean(true),
          useUlti: boolean(false),
          lead: boolean(true),
          intervalMs: bounded(80, 80, 1e4, true)
        } : {
          useAttack: boolean(true),
          useSuper: boolean(false),
          useHyper: boolean(false),
          superBrawlers: names(),
          lead: boolean(true),
          intervalMs: bounded(1, 1, 1e4, true)
        }
      ),
      create(context, resources, initial) {
        let config = initial, attackAt = 0, superAt = 0, hyperAt = 0, previousUlti = false, generation = -1, errorUntil = 0;
        const targets = new TargetTracker();
        context.subscribe(
          resources,
          (snapshot) => {
            if (generation !== snapshot.generation) {
              generation = snapshot.generation;
              attackAt = superAt = hyperAt = errorUntil = 0;
              previousUlti = false;
              targets.reset();
            }
            if (snapshot.time < errorUntil || snapshot.self.carrying || !valid(context.screen) || snapshot.time - context.screenAt > 200)
              return;
            const ulti = heldOnly && !!context.screen.add(offsets.BattleScreen_ultiJoyHeld).readU8();
            const rising = ulti && !previousUlti;
            previousUlti = ulti;
            const held = heldOnly && !ulti && !!(context.screen.add(offsets.BattleScreen_autoFireBtnHeld).readU8() | context.screen.add(offsets.BattleScreen_attackJoyHeld).readU8());
            if (heldOnly && !held && !rising) return;
            if (!heldOnly && !config.useAttack && !config.useSuper && !config.useHyper) return;
            const target = targets.pick(context, snapshot, heldOnly ? config.rangeCheck : true);
            if (!target) return;
            const aim = (speed = 0) => config.lead && (!heldOnly || config.aim) ? context.combat.aimPoint(target, speed) : { x: target.x, y: target.y };
            try {
              if ((heldOnly ? held : config.useAttack) && snapshot.time - attackAt >= Math.max(
                heldOnly ? 80 : 1,
                context.combat.interval(snapshot.self),
                config.intervalMs
              ) && context.lastAttackTick !== snapshot.time) {
                if (context.combat.fire(snapshot, aim(), target)) {
                  attackAt = snapshot.time;
                  context.lastAttackTick = snapshot.time;
                }
              }
              const superAllowed = heldOnly ? rising && config.useUlti : config.useSuper && (!config.superBrawlers.length || config.superBrawlers.includes(canonicalName(snapshot.self.name)));
              if (superAllowed && snapshot.time - superAt >= 1500) {
                superAt = snapshot.time;
                context.combat.cast(snapshot, 1, aim(context.combat.skillSpeed(snapshot.self, 1)));
              }
              if (!heldOnly && config.useHyper && snapshot.time - hyperAt >= 1500) {
                hyperAt = snapshot.time;
                context.input(snapshot.battle, 17);
              }
            } catch (error) {
              errorUntil = snapshot.time + 2e3;
              context.log.error(heldOnly ? "holdshoot" : "killaura", error);
            }
          },
          { priority: heldOnly ? 60 : 20, combat: true, label: heldOnly ? "holdshoot" : "killaura" }
        );
        return {
          configure(next) {
            config = next;
          }
        };
      }
    };
  }
  var holdshoot = shooting(true);
  var killaura = shooting(false);

  // agent/math/hazards.js
  var curve = [
    [0, 200, 0],
    [110, 515, 32],
    [207, 797, 216],
    [312, 999, 519],
    [411, 1066, 930],
    [513, 995, 1377],
    [557, 883, 1611]
  ];
  var cross = {
    CrossBomberProjectile: [125, 200, 800, 1015],
    CrossBomberUltiProjectile: [375, 100, 1600, 1115]
  };
  var replaced = /* @__PURE__ */ new Set(["CrossBomberProjectile", "CrossBomberUltiProjectile", "CactusSpike"]);
  function segmentDistance(point, segment) {
    const dx = segment.bx - segment.ax, dy = segment.by - segment.ay, length = dx * dx + dy * dy;
    const ratio = length < 1e-6 ? 0 : Math.max(
      0,
      Math.min(1, ((point.x - segment.ax) * dx + (point.y - segment.ay) * dy) / length)
    );
    return Math.hypot(point.x - segment.ax - dx * ratio, point.y - segment.ay - dy * ratio);
  }
  var DangerModel = class {
    variant = null;
    muted = /* @__PURE__ */ new Set();
    ignoredKey = "";
    reset() {
      this.variant = null;
      this.muted.clear();
      this.ignoredKey = "";
    }
    destroyed(records) {
      for (const shot of records) {
        if (this.variant || shot.name !== "CactusProjectile") continue;
        const dx = shot.x - shot.spawnX, dy = shot.y - shot.spawnY;
        if (dx * dx + dy * dy < 1) continue;
        const bearing = Math.atan2(dy, dx) * 180 / Math.PI;
        const difference = Math.abs(((bearing - (shot.angle || 0)) % 360 + 540) % 360 - 180);
        this.variant = difference > 22 ? "curve" : "straight";
      }
    }
    shapes(shot, now, grid) {
      const profile = cross[shot.name];
      if (profile) {
        if (!Number.isFinite(shot.targetX) || !Number.isFinite(shot.targetY) || shot.targetX === 0 || shot.targetY === 0 || Math.abs(shot.targetX) > 1e6 || Math.abs(shot.targetY) > 1e6)
          return null;
        const [radius, offset, travel, flight] = profile, arm = offset + travel;
        const land = (shot.spawnedAt || now) + flight, t0 = land - 50, t1 = land + travel / 3e3 * 1e3 + 50;
        return [
          {
            ax: shot.targetX - arm,
            ay: shot.targetY,
            bx: shot.targetX + arm,
            by: shot.targetY,
            radius,
            t0,
            t1
          },
          {
            ax: shot.targetX,
            ay: shot.targetY - arm,
            bx: shot.targetX,
            by: shot.targetY + arm,
            radius,
            t0,
            t1
          }
        ];
      }
      if (shot.name === "CactusSpike") return this.variant ? [] : null;
      if (shot.name !== "CactusProjectile" || !this.variant) return null;
      const angle = (shot.angle || 0) * Math.PI / 180, direction = { x: Math.cos(angle), y: Math.sin(angle) };
      const distance = trace(grid, { x: shot.spawnX, y: shot.spawnY }, direction, 2035, 0, 2);
      const x = shot.spawnX + direction.x * distance, y = shot.spawnY + direction.y * distance;
      const burst = (shot.spawnedAt || now) + 963 * distance / 2035, result = [];
      if (shot.spawnAreaRadius > 0)
        result.push({
          x,
          y,
          radius: shot.spawnAreaRadius,
          t0: burst,
          t1: burst + (shot.spawnAreaActiveTime || 700)
        });
      if (this.variant === "straight") {
        for (let arm = 0; arm < 3; arm++) {
          const angle2 = arm * Math.PI / 3, dx = Math.cos(angle2) * 1300, dy = Math.sin(angle2) * 1300;
          result.push({
            ax: x - dx,
            ay: y - dy,
            bx: x + dx,
            by: y + dy,
            radius: 50,
            t0: burst - 50,
            t1: burst + 410
          });
        }
      } else
        for (let arm = 0; arm < 6; arm++) {
          const cosine = Math.cos(arm * Math.PI / 3), sine = Math.sin(arm * Math.PI / 3);
          for (let i = 0; i < curve.length - 1; i++) {
            const [ta, ax, ay] = curve[i], [tb, bx, by] = curve[i + 1];
            result.push({
              ax: x + ax * cosine - ay * sine,
              ay: y + ax * sine + ay * cosine,
              bx: x + bx * cosine - by * sine,
              by: y + bx * sine + by * cosine,
              radius: 50,
              t0: burst + ta,
              t1: burst + tb
            });
          }
        }
      return result;
    }
    collect(snapshot, grid, margin, ignored) {
      const ignoredKey = JSON.stringify(ignored);
      if (ignoredKey !== this.ignoredKey) {
        this.muted.clear();
        this.ignoredKey = ignoredKey;
      }
      const live = new Set(snapshot.projectiles.map((shot) => shot.id));
      for (const id of this.muted) if (!live.has(id)) this.muted.delete(id);
      this.destroyed(snapshot.destroyed ?? []);
      const result = [], self = snapshot.self, pad = self.radius + margin * 2, now = snapshot.time;
      for (const shot of snapshot.projectiles) {
        if (ignored.includes(canonicalName(shot.ownerName))) this.muted.add(shot.id);
        if (this.muted.has(shot.id)) continue;
        const shaped = this.shapes(shot, now, grid);
        for (const shape of shaped ?? []) {
          if (shape.t1 <= now) continue;
          if ((shape.ax === void 0 ? Math.hypot(self.x - shape.x, self.y - shape.y) : segmentDistance(self, shape)) > 3200)
            continue;
          result.push({
            ...shape,
            radius: shape.radius + pad,
            vx: 0,
            vy: 0,
            until: (shape.t1 - now) / 1e3,
            segment: shape.ax === void 0 ? null : shape
          });
        }
        if (shaped && replaced.has(shot.name)) continue;
        const spec2 = kinds[shot.name] ?? {}, fit = fits[spec2.fit] ?? fits.fallback;
        if (spec2.drop || Math.hypot(shot.x - self.x, shot.y - self.y) > 3200) continue;
        const flown = Number.isFinite(shot.spawnX) && Number.isFinite(shot.spawnY) ? Math.hypot(shot.x - shot.spawnX, shot.y - shot.spawnY) : 0;
        let vx = Number.isFinite(shot.vx) ? shot.vx : 0, vy = Number.isFinite(shot.vy) ? shot.vy : 0;
        if (spec2.lockPath && flown > 120) {
          vx = (shot.x - shot.spawnX) / flown * (shot.speed || 1);
          vy = (shot.y - shot.spawnY) / flown * (shot.speed || 1);
        }
        if (spec2.speedMul > 0 && Math.hypot(vx, vy) > 3500) {
          vx *= spec2.speedMul;
          vy *= spec2.speedMul;
        }
        const speed = Math.hypot(vx, vy), blob = !!spec2.blob || !(spec2.lockPath || shot.isBeam) && (shot.indirect || shot.speed > 0 && shot.speed < 1600);
        const shotRadius = (shot.radius > 0 ? shot.radius : 100) + (spec2.growR || 0);
        const radius = shotRadius + pad + fit.pad + shotRadius * fit.grow;
        let reach = spec2.chargedRange > 0 && speed > 3500 ? spec2.chargedRange : spec2.maxRange || shot.castRange || 0;
        if (reach <= 0 && shot.indirect && (shot.targetX || shot.targetY))
          reach = Math.hypot(shot.targetX - shot.spawnX, shot.targetY - shot.spawnY);
        reach = (reach || 2800) + (spec2.reachAdj || 0);
        if (reach <= 0 || reach >= 7e4) reach = 2800;
        let left = Math.max(0, reach - flown);
        const age = Math.max(0, now - (shot.spawnedAt || now));
        if (spec2.fade) left = Math.max(0, reach * (1 - age / 1e3));
        else if (spec2.home) {
          const home = Number.isFinite(shot.ownerX) && Number.isFinite(shot.ownerY) && (shot.ownerX || shot.ownerY) ? { x: shot.ownerX, y: shot.ownerY } : shot.targetX || shot.targetY ? { x: shot.targetX, y: shot.targetY } : null;
          if (home) left = Math.hypot(home.x - shot.x, home.y - shot.y);
        }
        const along = speed > 0 ? ((self.x - shot.x) * vx + (self.y - shot.y) * vy) / speed : 0;
        if (!blob && speed >= 1) {
          if (along < -50 || along > left + shotRadius) continue;
          if (!shot.indirect && !sight(grid, shot, {
            x: shot.x + vx / speed * Math.max(along, 0),
            y: shot.y + vy / speed * Math.max(along, 0)
          }))
            continue;
        }
        if (left <= 10 || left < 0.85 * Math.max(0, Math.hypot(shot.x - self.x, shot.y - self.y) - pad - shotRadius))
          continue;
        result.push({
          x: shot.x,
          y: shot.y,
          vx: blob ? 0 : vx,
          vy: blob ? 0 : vy,
          radius,
          left,
          pathLength: left + shotRadius,
          age,
          fadeBase: spec2.fadeBase || 0,
          fadeK: spec2.fadeK || 0
        });
      }
      return result;
    }
  };
  function clearance(hazards, origin, velocity, horizon = 1) {
    let result = Infinity;
    for (const hazard of hazards) {
      let maximum = horizon;
      if (hazard.until > 0) maximum = Math.min(maximum, hazard.until);
      if (hazard.segment) {
        for (let i = 0; i <= 4; i++) {
          const time = maximum * i / 4;
          result = Math.min(
            result,
            segmentDistance(
              { x: origin.x + velocity.x * time, y: origin.y + velocity.y * time },
              hazard.segment
            ) - hazard.radius
          );
        }
      } else {
        const speed = Math.hypot(hazard.vx, hazard.vy);
        if (speed > 1) {
          if (hazard.left > 0) maximum = Math.min(maximum, hazard.left / speed);
          if (hazard.pathLength > 0) maximum = Math.min(maximum, hazard.pathLength / speed);
        }
        result = Math.min(
          result,
          closestApproach(
            { x: hazard.x - origin.x, y: hazard.y - origin.y },
            { x: hazard.vx - velocity.x, y: hazard.vy - velocity.y },
            maximum
          ) - hazard.radius
        );
      }
    }
    return result;
  }

  // agent/features/movement.js
  function sendMove(context, logic, point) {
    if (!valid(logic) || !Number.isFinite(point.x) || !Number.isFinite(point.y) || Math.abs(point.x) > 1e5 || Math.abs(point.y) > 1e5)
      return false;
    const target = clampPoint(context.world.grid, point);
    context.native.LogicBattleModeClient_setClientPredictionMoveTo(logic, target.x, target.y, 1);
    return context.input(logic, 2, (input) => {
      input.add(offsets.ClientInput_x).writeS32(target.x);
      input.add(offsets.ClientInput_y).writeS32(target.y);
    });
  }

  // agent/features/autododge.js
  function createDodgePlanner() {
    const model = new DangerModel();
    let heading = null, index = -1, holdUntil = 0, dangerAt = 0, nextAt = 0, generation = -1, count = 0, directions = [], scores = new Float64Array(0);
    function reset() {
      model.reset();
      heading = null;
      index = -1;
      holdUntil = dangerAt = nextAt = 0;
    }
    return {
      reset,
      get direction() {
        return heading;
      },
      update(snapshot, grid, config) {
        if (snapshot.generation !== generation) {
          reset();
          generation = snapshot.generation;
        }
        if (count !== config.directionPrecision) {
          count = config.directionPrecision;
          directions = Array.from({ length: count }, (_, i) => ({
            x: Math.cos(i * Math.PI * 2 / count),
            y: Math.sin(i * Math.PI * 2 / count)
          }));
          scores = new Float64Array(count);
          heading = null;
          index = -1;
        }
        const reaction = config.reactionSpeed / 100, interval = config.intervalMs || Math.max(16, Math.round(32 - reaction * 16));
        if (snapshot.time < nextAt) return null;
        nextAt = snapshot.time + interval;
        const threats = model.collect(snapshot, grid, config.safetyMargin, config.ignoredBrawlers);
        if (!threats.length) {
          if (heading && snapshot.time - dangerAt > 120) {
            heading = null;
            index = -1;
          }
          return null;
        }
        const self = snapshot.self, horizon = config.horizon, stay = clearance(threats, self, { x: 0, y: 0 }, horizon);
        if (stay < 40) dangerAt = snapshot.time;
        if (stay >= 40 && (!heading || snapshot.time - dangerAt > 120)) {
          heading = null;
          index = -1;
          return null;
        }
        let chosen = 0, bestScore = -Infinity;
        for (let i = 0; i < directions.length; i++) {
          const direction = directions[i];
          let value = clearance(
            threats,
            self,
            { x: direction.x * self.speed, y: direction.y * self.speed },
            horizon
          );
          for (let probe = 1; probe <= 3; probe++)
            if (blocked(
              grid,
              {
                x: self.x + direction.x * self.speed * 0.35 * probe,
                y: self.y + direction.y * self.speed * 0.35 * probe
              },
              240
            ))
              value -= 9e3 * (4 - probe);
          if (heading) value += 100 * (direction.x * heading.x + direction.y * heading.y);
          scores[i] = value;
          if (value > bestScore) {
            bestScore = value;
            chosen = i;
          }
        }
        const lock = Math.max(80, Math.round(260 - reaction * 180));
        if (index >= 0 && snapshot.time < holdUntil && chosen !== index && scores[index] + 120 >= scores[chosen])
          chosen = index;
        else if (snapshot.time >= holdUntil || chosen !== index) holdUntil = snapshot.time + lock;
        if (scores[chosen] <= stay) {
          heading = null;
          index = -1;
          return null;
        }
        index = chosen;
        heading = directions[chosen];
        return clampPoint(grid, { x: self.x + heading.x * 600, y: self.y + heading.y * 600 });
      }
    };
  }
  var autododge = {
    options: compatibleOptions({
      reactionSpeed: bounded(50, 0, 100),
      directionPrecision: bounded(48, 8, 128, true),
      safetyMargin: bounded(25, 0, 120),
      ignoredBrawlers: names(),
      horizon: bounded(1, 0.1, 2),
      intervalMs: {
        default: 0,
        valid: (value) => typeof value === "number" && Number.isFinite(value),
        convert: (value) => Math.max(16, Math.min(200, value | 0))
      }
    }),
    create(context, resources, initial) {
      let config = initial;
      const planner = createDodgePlanner();
      resources.own(() => {
        context.dodgeDirection = null;
        planner.reset();
      });
      context.subscribe(
        resources,
        (snapshot) => {
          const target = planner.update(snapshot, context.world.grid, config);
          context.dodgeDirection = planner.direction;
          if (target && !context.speedhackActive) sendMove(context, snapshot.battle, target);
        },
        { projectiles: true, priority: 30, label: "autododge" }
      );
      return {
        configure(next) {
          config = next;
        }
      };
    }
  };

  // agent/features/spinner.js
  var spinner = {
    options: compatibleOptions({
      speed: {
        default: null,
        valid: (v) => typeof v === "number" && Number.isFinite(v),
        convert: (v) => Math.max(0, Math.min(100, v))
      },
      radius: bounded(20, 20, 400, true),
      allowMoving: boolean(false)
    }),
    create(context, resources, initial) {
      let config = initial, phase = 0, generation = -1;
      context.subscribe(
        resources,
        (snapshot) => {
          if (generation !== snapshot.generation) {
            generation = snapshot.generation;
            phase = 0;
          }
        },
        { priority: 40, label: "spinner" }
      );
      context.hook(resources, "BattleScreen__updateMovement", {
        onEnter(args) {
          if (!context.fresh() || context.dodgeDirection) return;
          if (!config.allowMoving && args[0].add(offsets.BattleScreen_movePending).readU16()) return;
          phase = (phase + (config.speed === null ? Math.PI / 4 : 0.1 + config.speed / 100 * 1.4)) % (Math.PI * 2);
          const snapshot = context.world.snapshot;
          sendMove(context, snapshot.battle, {
            x: snapshot.self.x + Math.cos(phase) * config.radius,
            y: snapshot.self.y + Math.sin(phase) * config.radius
          });
        }
      });
      return {
        configure(next) {
          config = next;
        }
      };
    }
  };

  // agent/math/pathfinding.js
  var signStep = (value) => Math.sign(value) * 104;
  function slideMove(origin, target, query) {
    const first = query(target);
    if (!first.code) return target;
    const dx = target.x - origin.x, dy = target.y - origin.y;
    if (Math.hypot(dx, dy) < 1e-3) return { ...origin };
    const offset = (hit2) => {
      let x2 = hit2.x - origin.x, y2 = hit2.y - origin.y;
      const distance = Math.hypot(x2, y2);
      if (distance >= 21) {
        x2 = Math.trunc((distance - 20) * x2 / distance);
        y2 = Math.trunc((distance - 20) * y2 / distance);
      }
      return { x: x2, y: y2, distance };
    };
    const hit = offset(first);
    if (hit.distance >= 300)
      return { x: Math.round(origin.x + hit.x), y: Math.round(origin.y + hit.y) };
    const near = { x: origin.x + hit.x, y: origin.y + hit.y };
    const side = (positive, negative, fallback) => {
      const a = query(positive).code, b = query(negative).code;
      return !a && !b || a && b ? signStep(fallback) : !b ? -104 : 104;
    };
    let x = 0, y = 0;
    if (first.code === 1 || first.code === 4) {
      if (Math.abs(dx) < 1e-3 || Math.abs(dy / dx) > 2.5) {
        if (hit.y !== 0) {
          const shift = hit.y > 0 ? 200 : -200;
          x = side(
            { x: near.x + 100, y: near.y + shift },
            { x: near.x - 100, y: near.y + shift },
            hit.x
          );
        } else x = signStep(hit.x);
      } else x = signStep(hit.x);
    } else if (Math.abs(dx) >= 1e-3 && Math.abs(dx / dy) > 2.5 && hit.x !== 0) {
      const shift = hit.x > 0 ? 200 : -200;
      y = side({ x: near.x + shift, y: near.y + 100 }, { x: near.x + shift, y: near.y - 100 }, hit.y);
    } else y = signStep(hit.y);
    const candidate = { x: origin.x + x, y: origin.y + y }, second = query(candidate);
    if (!second.code) return { x: Math.round(candidate.x), y: Math.round(candidate.y) };
    const adjusted = offset(second);
    return adjusted.distance >= 21 ? { x: Math.round(origin.x + adjusted.x), y: Math.round(origin.y + adjusted.y) } : { ...origin };
  }

  // agent/features/speedhack.js
  var speedhack = {
    options: compatibleOptions({
      multiplier: bounded(3.2, 1, 10),
      intervalMs: bounded(10, 3, 200, true)
    }),
    create(context, resources, initial) {
      let config = initial, lastBattle = 0, generation = -1, frames = 0, tps = 0, pending = 0, lastSend = 0;
      const output = Memory.alloc(16), n = context.native;
      context.speedhackActive = true;
      resources.own(() => {
        context.speedhackActive = false;
      });
      context.subscribe(
        resources,
        (snapshot) => {
          if (generation !== snapshot.generation || snapshot.time - lastBattle > 32) {
            generation = snapshot.generation;
            pending = frames = tps = lastSend = 0;
          }
          lastBattle = snapshot.time;
        },
        { priority: 70, label: "speedhack" }
      );
      const active = () => context.world.snapshot && Date.now() - lastBattle < 32;
      context.hook(resources, "Speed_update", {
        onEnter() {
          frames++;
        },
        onLeave() {
          if (active())
            pending = tps >= 400 ? 0 : Math.min(8, pending + (400 - (tps || 60)) / (tps || 60));
        }
      });
      resources.interval(() => {
        tps = frames;
        frames = 0;
      }, 1e3);
      function step() {
        if (!active()) return;
        const snapshot = context.world.snapshot, main = n.Control_getCharacter();
        if (!valid(main)) return;
        const controller2 = main.add(offsets.Control_controller).readPointer();
        if (!valid(controller2)) return;
        const movement = controller2.add(offsets.Control_movement).readPointer();
        if (!valid(movement)) return;
        let direction = context.dodgeDirection;
        if (!direction) {
          if (!movement.add(offsets.Control_isMoving).readU8()) return;
          const sign = context.base.add(offsets.Control_flipDirection).readU8() & 1 ? 1 : -1;
          const dx = (n.Control_getX1(main) - n.Control_getX2(main)) * sign, dy = (n.Control_getY1(main) - n.Control_getY2(main)) * sign, length = Math.hypot(dx, dy);
          if (length < 0.01) return;
          direction = { x: dx / length, y: dy / length };
        }
        main.add(offsets.Speed_reset).writeFloat(0);
        const own = n.Speed_getLocal(snapshot.battle);
        if (!valid(own)) return;
        const origin = { x: n.Speed_getX(own), y: n.Speed_getY(own) }, speed = own.add(offsets.Speed_value).readInt();
        let distance = speed >= 1 ? config.multiplier * speed / 20 : 114;
        distance = Math.max(68, Math.min(distance, speed / 10));
        if (tps > 560) distance *= Math.pow(560 / tps, 0.5);
        const map = n.LogicBattleModeClient__getTileMap(snapshot.battle);
        if (!valid(map)) return;
        const diagonal = !!(n.Speed_diagonal(own) & 1);
        const query = (point) => {
          output.writeS32(-1);
          output.add(4).writeS32(-1);
          const code = n.Speed_pathfind(
            origin.x,
            origin.y,
            Math.round(point.x),
            Math.round(point.y),
            map,
            output,
            diagonal,
            0,
            0,
            1
          );
          return { code, x: output.readS32(), y: output.add(4).readS32() };
        };
        const target = slideMove(
          origin,
          {
            x: Math.round(origin.x + direction.x * distance),
            y: Math.round(origin.y + direction.y * distance)
          },
          query
        );
        const game = n.Speed_game();
        if (!valid(game)) return;
        const logic = n.Speed_getLogic(game.add(offsets.Speed_characterContext).readPointer());
        if (!valid(logic)) return;
        n.Speed_setPosition(logic, target.x, target.y, true);
        if (Date.now() - lastSend >= 10) {
          lastSend = Date.now();
          context.input(snapshot.battle, 2, (input) => {
            input.add(offsets.ClientInput_x).writeS32(target.x);
            input.add(offsets.ClientInput_y).writeS32(target.y);
          });
        }
      }
      let timer = null;
      function schedule() {
        if (timer !== null) clearInterval(timer);
        timer = setInterval(context.log.guard("speedhack movement", step), config.intervalMs);
      }
      resources.own(() => {
        if (timer !== null) clearInterval(timer);
      });
      schedule();
      resources.interval(
        context.log.guard("speedhack compensation", () => {
          if (!active() || pending < 1) return;
          const battle = context.world.snapshot.battle, own = n.Speed_getLocal(battle);
          if (!valid(own)) return;
          const sequence = battle.add(offsets.Speed_sequence).readInt();
          n.Speed_drain(own, sequence / 50 | 0, sequence % 50 * 20, battle, 0);
          pending--;
        }),
        3
      );
      return {
        configure(next) {
          config = next;
          schedule();
        }
      };
    }
  };

  // agent/features/camera.js
  var camera = {
    options: compatibleOptions({
      mode: {
        default: 3,
        valid: (value) => typeof value === "number" && Number.isFinite(value),
        convert: (value) => (value | 0) === 6 ? 6 : 3
      }
    }),
    create(context, resources, initial) {
      let config = initial, screen = null, original = 0, lastSeen = 0;
      context.hook(resources, "BattleScreen__updateCameraParameters", {
        onEnter(args) {
          lastSeen = Date.now();
          if (!screen?.equals(args[0])) {
            screen = args[0];
            original = screen.add(offsets.BattleScreen_cameraMode).readS32();
          }
          screen.add(offsets.BattleScreen_cameraMode).writeS32(config.mode);
        }
      });
      resources.own(() => {
        if (screen && (context.screen?.equals(screen) || Date.now() - lastSeen < 2e3))
          screen.add(offsets.BattleScreen_cameraMode).writeS32(original);
      });
      return {
        configure(next) {
          config = next;
        }
      };
    }
  };

  // agent/features/messages.js
  function emote(nativeName, fallback, slot) {
    return {
      options: compatibleOptions({ intervalMs: bounded(fallback, 100, 5e3, true) }),
      create(context, resources, initial) {
        let config = initial, lastAt = 0, battle = null;
        context.hook(resources, "LogicBattleModeClient_update", {
          onEnter(args) {
            if (!battle?.equals(args[0])) {
              battle = args[0];
              lastAt = 0;
            }
            const now = Date.now();
            if (now - lastAt < config.intervalMs) return;
            if (nativeName === "CombatHUD__sendSprayCommand") {
              const live = context.native.BattleMode_getInstance();
              if (!valid(live) || !valid(live.add(offsets.BattleMode_objectManagerPtr).readPointer()))
                return;
            }
            lastAt = now;
            context.native[nativeName](slot);
          }
        });
        return {
          configure(next) {
            config = next;
          }
        };
      }
    };
  }
  var pin = emote("CombatHUD__sendPinCommand", 800, 0);
  var spray = emote("CombatHUD__sendSprayCommand", 600, 10);
  var chatspam = {
    options: compatibleOptions({
      message: {
        default: "",
        valid: (value) => typeof value === "string",
        convert: (value) => value.slice(0, 128)
      },
      intervalMs: bounded(600, 50, 6e4, true)
    }),
    create(context, resources, initial) {
      let config = initial, nextAt = 0;
      const free = new NativeFunction(
        Process.getModuleByName("libc.so").getExportByName("free"),
        "void",
        ["pointer"]
      );
      let timer = null;
      const sendOnce = context.log.guard("chat", () => {
        if (!config.message || Date.now() < nextAt) return;
        nextAt = Date.now() + config.intervalMs;
        const manager = context.base.add(offsets.MessageManager_instance).readPointer();
        if (!valid(manager)) return;
        const message = context.native.operator_new(512);
        if (!valid(message)) throw new Error("TeamChatMessage allocation failed");
        let constructed = false, transferred = false;
        try {
          context.native.TeamChatMessage__ctor(message);
          constructed = true;
          context.native.StringCtor(
            message.add(offsets.TeamChatMessage_messageOffset),
            Memory.allocUtf8String(config.message)
          );
          context.native.MessageManager__sendMessage(manager, message);
          transferred = true;
        } finally {
          if (!transferred) {
            if (constructed)
              context.native.ScString_destruct(message.add(offsets.TeamChatMessage_messageOffset));
            free(message);
          }
        }
      });
      const restart = () => {
        if (timer !== null) clearInterval(timer);
        timer = setInterval(sendOnce, config.intervalMs);
      };
      resources.own(() => {
        if (timer !== null) clearInterval(timer);
      });
      restart();
      return {
        configure(next) {
          config = next;
          nextAt = 0;
          restart();
        }
      };
    }
  };

  // agent/features/framerate.js
  var restoreFps = (value) => Number.isFinite(value) && value > 0 && value <= 9999 ? value : 60;
  var fpsunlock = {
    options: compatibleOptions({ target: bounded(9999, 30, 9999, true) }),
    create(context, resources, initial) {
      let config = initial, manager = null, display = null, interval = -1;
      const target = context.base.add(offsets.FramerateManager_targetFps), original = restoreFps(target.readDouble());
      let originals = null;
      function capture(pointer) {
        if (!valid(pointer)) return;
        if (!manager?.equals(pointer)) {
          manager = pointer;
          originals = [restoreFps(manager.readDouble()), restoreFps(manager.add(328).readDouble())];
        }
      }
      function apply() {
        target.writeDouble(config.target);
        if (manager) {
          manager.writeDouble(config.target);
          manager.add(328).writeDouble(config.target);
        }
      }
      context.hook(resources, "FramerateManager__setSegment", {
        onEnter(args) {
          capture(args[0]);
          args[1] = ptr(2);
        },
        onLeave() {
          apply();
        }
      });
      context.hook(resources, "FramerateManager__setLimit", {
        onEnter(args) {
          capture(args[0]);
          apply();
        },
        onLeave() {
          apply();
        }
      });
      context.egl.subscribe(resources, (dpy) => {
        display = dpy;
        apply();
        if (interval !== 0) {
          if (context.egl.interval(dpy, 0)) interval = 0;
        }
      });
      resources.interval(context.log.guard("fps unlock", apply), 250);
      resources.own(() => {
        target.writeDouble(original);
        if (manager && originals) {
          manager.writeDouble(originals[0]);
          manager.add(328).writeDouble(originals[1]);
        }
        if (display) context.egl.interval(display, 1);
      });
      apply();
      return {
        configure(next) {
          config = next;
          apply();
        }
      };
    }
  };

  // agent/native/graphics.js
  function createLineRenderer() {
    const bind = (name, result, args) => {
      const address = findExport(name, ["libGLESv2.so", "libGLESv2.so.2"]);
      if (!address) throw new Error("Missing GLES export: " + name);
      return new NativeFunction(address, result, args);
    };
    const gl = {
      createShader: bind("glCreateShader", "uint", ["uint"]),
      shaderSource: bind("glShaderSource", "void", ["uint", "int", "pointer", "pointer"]),
      compileShader: bind("glCompileShader", "void", ["uint"]),
      getShader: bind("glGetShaderiv", "void", ["uint", "uint", "pointer"]),
      deleteShader: bind("glDeleteShader", "void", ["uint"]),
      createProgram: bind("glCreateProgram", "uint", []),
      attachShader: bind("glAttachShader", "void", ["uint", "uint"]),
      linkProgram: bind("glLinkProgram", "void", ["uint"]),
      getProgram: bind("glGetProgramiv", "void", ["uint", "uint", "pointer"]),
      deleteProgram: bind("glDeleteProgram", "void", ["uint"]),
      useProgram: bind("glUseProgram", "void", ["uint"]),
      attrib: bind("glGetAttribLocation", "int", ["uint", "pointer"]),
      getInt: bind("glGetIntegerv", "void", ["uint", "pointer"]),
      getFloat: bind("glGetFloatv", "void", ["uint", "pointer"]),
      getBoolean: bind("glGetBooleanv", "void", ["uint", "pointer"]),
      colorMask: bind("glColorMask", "void", ["uchar", "uchar", "uchar", "uchar"]),
      enabled: bind("glIsEnabled", "uchar", ["uint"]),
      enable: bind("glEnable", "void", ["uint"]),
      disable: bind("glDisable", "void", ["uint"]),
      genBuffers: bind("glGenBuffers", "void", ["int", "pointer"]),
      deleteBuffers: bind("glDeleteBuffers", "void", ["int", "pointer"]),
      bindBuffer: bind("glBindBuffer", "void", ["uint", "uint"]),
      bufferData: bind("glBufferData", "void", ["uint", "ulong", "pointer", "uint"]),
      getAttrib: bind("glGetVertexAttribiv", "void", ["uint", "uint", "pointer"]),
      getAttribPointer: bind("glGetVertexAttribPointerv", "void", ["uint", "uint", "pointer"]),
      enableAttrib: bind("glEnableVertexAttribArray", "void", ["uint"]),
      disableAttrib: bind("glDisableVertexAttribArray", "void", ["uint"]),
      pointer: bind("glVertexAttribPointer", "void", [
        "uint",
        "int",
        "uint",
        "uchar",
        "int",
        "pointer"
      ]),
      draw: bind("glDrawArrays", "void", ["uint", "int", "int"]),
      blend: bind("glBlendFuncSeparate", "void", ["uint", "uint", "uint", "uint"]),
      equation: bind("glBlendEquationSeparate", "void", ["uint", "uint"]),
      lineWidth: bind("glLineWidth", "void", ["float"])
    };
    const scratch = Memory.alloc(64);
    const integer = (key) => {
      gl.getInt(key, scratch);
      return scratch.readS32();
    };
    const attrib = (index, key) => {
      gl.getAttrib(index, key, scratch);
      return scratch.readS32();
    };
    let program = 0, buffer = 0, position = -1, color2 = -1, capacity = 0, memory = null, vertexData = null;
    let vao = 0, vaoApi = null;
    function shader(type, source) {
      const id = gl.createShader(type);
      if (!id) throw new Error("Overlay shader allocation failed");
      try {
        const sources = Memory.alloc(8);
        sources.writePointer(Memory.allocUtf8String(source));
        gl.shaderSource(id, 1, sources, ptr(0));
        gl.compileShader(id);
        gl.getShader(id, 35713, scratch);
        if (!scratch.readS32()) throw new Error("Overlay shader failed");
        return id;
      } catch (error) {
        gl.deleteShader(id);
        throw error;
      }
    }
    function dispose() {
      if (vao) {
        scratch.writeU32(vao);
        vaoApi.remove(1, scratch);
        vao = 0;
      }
      if (buffer) {
        scratch.writeU32(buffer);
        gl.deleteBuffers(1, scratch);
        buffer = 0;
      }
      if (program) {
        gl.deleteProgram(program);
        program = 0;
      }
    }
    function initialize() {
      const vertex = shader(
        35633,
        "attribute vec2 position; attribute vec4 color; varying vec4 tint; void main(){tint=color;gl_Position=vec4(position,0.0,1.0);}"
      );
      let fragment = 0;
      try {
        fragment = shader(
          35632,
          "precision mediump float; varying vec4 tint; void main(){gl_FragColor=tint;}"
        );
        program = gl.createProgram();
        if (!program) throw new Error("Overlay program allocation failed");
        gl.attachShader(program, vertex);
        gl.attachShader(program, fragment);
        gl.linkProgram(program);
        gl.getProgram(program, 35714, scratch);
        if (!scratch.readS32()) throw new Error("Overlay link failed");
        position = gl.attrib(program, Memory.allocUtf8String("position"));
        color2 = gl.attrib(program, Memory.allocUtf8String("color"));
        if (position < 0 || color2 < 0) throw new Error("Overlay attributes missing");
        gl.genBuffers(1, scratch);
        buffer = scratch.readU32();
        if (!buffer) throw new Error("Overlay buffer allocation failed");
        const versionAddress = findExport("glGetString", ["libGLESv2.so", "libGLESv2.so.2"]);
        const version = versionAddress ? new NativeFunction(versionAddress, "pointer", ["uint"])(7938) : null;
        if (version && !version.isNull() && /OpenGL ES 3/.test(version.readCString())) {
          const resolve = (name, result, args) => {
            const address = findExport(name, ["libGLESv2.so", "libGLESv3.so"]);
            if (!address) throw new Error("Missing GLES3 export: " + name);
            return new NativeFunction(address, result, args);
          };
          vaoApi = {
            make: resolve("glGenVertexArrays", "void", ["int", "pointer"]),
            bind: resolve("glBindVertexArray", "void", ["uint"]),
            remove: resolve("glDeleteVertexArrays", "void", ["int", "pointer"])
          };
          vaoApi.make(1, scratch);
          vao = scratch.readU32();
          if (!vao) throw new Error("Overlay vertex array allocation failed");
        }
      } catch (error) {
        dispose();
        throw error;
      } finally {
        gl.deleteShader(vertex);
        if (fragment) gl.deleteShader(fragment);
      }
    }
    function saveAttribute(index) {
      const result = {
        index,
        enabled: attrib(index, 34338),
        size: attrib(index, 34339),
        type: attrib(index, 34341),
        normalized: attrib(index, 34922),
        stride: attrib(index, 34340),
        buffer: attrib(index, 34975)
      };
      gl.getAttribPointer(index, 34373, scratch);
      result.pointer = scratch.readPointer();
      return result;
    }
    return {
      dispose,
      draw(vertices) {
        if (!vertices.length) return;
        if (!program) initialize();
        const oldProgram = integer(35725), oldBuffer = integer(34964), attributes = vao ? [] : [saveAttribute(position), saveAttribute(color2)];
        const oldVao = vao ? integer(34229) : 0;
        const capabilities = [2929, 2960, 3089, 3042, 2884], enabled = capabilities.map((cap) => gl.enabled(cap));
        const blend = [integer(32969), integer(32968), integer(32971), integer(32970)];
        const equation = [integer(32777), integer(34877)];
        gl.getBoolean(3107, scratch);
        const mask = Array.from(new Uint8Array(scratch.readByteArray(4)));
        gl.getFloat(2849, scratch);
        const width = scratch.readFloat();
        try {
          for (const cap of capabilities) gl.disable(cap);
          gl.enable(3042);
          gl.blend(770, 771, 770, 771);
          gl.equation(32774, 32774);
          gl.colorMask(1, 1, 1, 1);
          gl.lineWidth(3);
          gl.useProgram(program);
          if (vao) vaoApi.bind(vao);
          const byteLength = vertices.length * 4;
          if (byteLength > capacity) {
            capacity = Math.max(byteLength, capacity * 2, 4096);
            memory = Memory.alloc(capacity);
            vertexData = new Float32Array(capacity / 4);
          }
          vertexData.set(vertices);
          memory.writeByteArray(new Uint8Array(vertexData.buffer, 0, byteLength));
          gl.bindBuffer(34962, buffer);
          gl.bufferData(34962, byteLength, memory, 35048);
          gl.enableAttrib(position);
          gl.pointer(position, 2, 5126, 0, 24, ptr(0));
          gl.enableAttrib(color2);
          gl.pointer(color2, 4, 5126, 0, 24, ptr(8));
          gl.draw(1, 0, vertices.length / 6);
        } finally {
          for (const item of attributes) {
            gl.bindBuffer(34962, item.buffer);
            gl.pointer(item.index, item.size, item.type, item.normalized, item.stride, item.pointer);
            if (!item.enabled) gl.disableAttrib(item.index);
          }
          if (vao) vaoApi.bind(oldVao);
          gl.bindBuffer(34962, oldBuffer);
          gl.useProgram(oldProgram);
          gl.blend(...blend);
          gl.equation(...equation);
          gl.colorMask(...mask);
          gl.lineWidth(width);
          capabilities.forEach((cap, i) => {
            if (enabled[i]) gl.enable(cap);
            else gl.disable(cap);
          });
        }
      }
    };
  }

  // agent/math/overlay.js
  var circle = Array.from({ length: 32 }, (_, i) => [
    Math.cos(i * Math.PI / 16),
    Math.sin(i * Math.PI / 16)
  ]);
  function project(matrix, x, y) {
    const w = matrix[3] * x - matrix[7] * y + matrix[15];
    return w > 1e-6 ? [
      (matrix[0] * x - matrix[4] * y + matrix[12]) / w,
      (matrix[1] * x - matrix[5] * y + matrix[13]) / w
    ] : null;
  }
  var mix = (a, b, t) => a.map((value, i) => value + (b[i] - value) * t);
  function espGeometry(snapshot, grid, matrix, width, height, config) {
    const vertices = [];
    function segment(a, b, first, last = first) {
      if (a && b && vertices.length < 2048 * 6) vertices.push(...a, ...first, ...b, ...last);
    }
    function ring(character, radius, first, last, gradient2) {
      const points = circle.map(
        ([x, y]) => project(matrix, character.x + x * radius, character.y + y * radius)
      );
      points.forEach(
        (point, i) => segment(
          point,
          points[(i + 1) % 32],
          gradient2 ? mix(first, last, i / 32) : first,
          gradient2 ? mix(first, last, (i + 1) / 32) : first
        )
      );
    }
    const targets = snapshot.enemies.map((enemy) => ({ enemy, point: project(matrix, enemy.x, enemy.y) })).filter((row) => row.point && row.enemy.x !== -1 && row.enemy.y !== -1).slice(0, 8);
    if (config.showEnemyRange) {
      for (const { enemy } of targets)
        if (enemy.range > 0)
          ring(
            enemy,
            enemy.range,
            config.enemyRangeColor,
            config.enemyRangeColor2,
            config.enemyRangeGradient
          );
    }
    if (config.showOwnRange && snapshot.self.range > 0)
      ring(
        snapshot.self,
        snapshot.self.range,
        config.ownRangeColor,
        config.ownRangeColor2,
        config.ownRangeGradient
      );
    const own = project(matrix, snapshot.self.x, snapshot.self.y);
    if (config.showEnemyBox)
      for (const { enemy, point } of targets) {
        if (own && sight(grid, snapshot.self, enemy))
          segment(
            own,
            point,
            config.enemyColor,
            config.enemyGradient ? config.enemyColor2 : config.enemyColor
          );
        const [x, y] = point, points = [
          [x - 40 / width, y],
          [x + 40 / width, y],
          [x + 40 / width, y + 120 / height],
          [x - 40 / width, y + 120 / height]
        ];
        points.forEach(
          (point2, i) => segment(
            point2,
            points[(i + 1) % 4],
            config.enemyGradient ? mix(config.enemyColor, config.enemyColor2, i / 4) : config.enemyColor,
            config.enemyGradient ? mix(config.enemyColor, config.enemyColor2, (i + 1) % 4 / 4) : config.enemyColor
          )
        );
      }
    return vertices;
  }

  // agent/features/overlay.js
  var color = (fallback) => ({
    default: fallback,
    valid: (value) => !!value,
    convert: (value) => {
      if (!Array.isArray(value) || value.length < 3) return [...fallback];
      return [0, 1, 2, 3].map(
        (index) => index === 3 && value.length < 4 ? fallback[3] : Math.max(0, Math.min(1, +value[index] || 0))
      );
    }
  });
  var esp = {
    options: compatibleOptions({
      showEnemyBox: boolean(true),
      showOwnRange: boolean(true),
      showEnemyRange: boolean(true),
      enemyColor: color([1, 0.2, 0.2, 0.9]),
      enemyColor2: color([0.95, 0.2, 0.95, 0.9]),
      enemyGradient: boolean(false),
      ownRangeColor: color([0.2, 0.9, 0.95, 0.55]),
      ownRangeColor2: color([0.95, 0.2, 0.95, 0.55]),
      ownRangeGradient: boolean(false),
      enemyRangeColor: color([0, 0, 0, 0.6]),
      enemyRangeColor2: color([1, 0.2, 0.2, 0.6]),
      enemyRangeGradient: boolean(false)
    }),
    create(context, resources, initial) {
      let config = initial, closed = false, renderer = null, ownerContext = null;
      const retired = /* @__PURE__ */ new Set();
      let finishCleanup = null;
      context.useWorld(resources);
      const subscription = new Resources();
      resources.own(() => {
        closed = true;
        if (!renderer && !retired.size) {
          subscription.close();
          return;
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            subscription.close();
            reject(
              new Error(
                "Overlay cleanup requires an active EGL frame; GPU objects remain until the context is destroyed"
              )
            );
          }, 1e3);
          finishCleanup = () => {
            clearTimeout(timer);
            subscription.close();
            resolve();
          };
        });
      });
      context.egl.subscribe(
        subscription,
        context.log.guard("overlay", function() {
          const current = context.egl.context();
          if (!current || current.isNull()) return;
          for (const item of retired) {
            if (item.context.equals(current)) {
              item.renderer.dispose();
              retired.delete(item);
            }
          }
          if (closed) {
            if (renderer && ownerContext.equals(current)) {
              renderer.dispose();
              renderer = null;
            }
            if (!renderer && retired.size === 0) finishCleanup?.();
            return;
          }
          if (!context.world.snapshot || Date.now() - context.world.snapshot.time > 1500 || !context.screen || Date.now() - context.screenAt > 2e3)
            return;
          if (ownerContext && !ownerContext.equals(current)) {
            retired.add({ context: ownerContext, renderer });
            renderer = null;
          }
          if (!renderer) {
            renderer = createLineRenderer();
            ownerContext = current;
          }
          const matrix = new Float32Array(
            context.screen.add(offsets.BattleScreen_viewMatrix).readByteArray(64)
          );
          if (![...matrix].every(Number.isFinite)) return;
          const width = context.screen.add(offsets.BattleScreen_screenWidth).readFloat(), height = context.screen.add(offsets.BattleScreen_screenHeight).readFloat();
          if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
            return;
          renderer.draw(
            espGeometry(context.world.snapshot, context.world.grid, matrix, width, height, config)
          );
        })
      );
      return {
        configure(next) {
          config = next;
        }
      };
    }
  };

  // agent/features/fps.js
  function createFrameMeter() {
    const samples = [];
    let head = 0;
    return {
      reset() {
        samples.length = 0;
        head = 0;
      },
      sample(now) {
        samples.push(now);
        while (head < samples.length && now - samples[head] > 1e3) head++;
        if (head > 1024) {
          samples.splice(0, head);
          head = 0;
        }
        return samples.length - head;
      }
    };
  }
  var fps = {
    options: compatibleOptions({
      x: bounded(570, -200, 3e3, true),
      y: bounded(80, -200, 3e3, true),
      intervalMs: bounded(250, 50, 1e4, true),
      telemetry: boolean(false)
    }),
    create(context, resources, initial) {
      let config = initial, lastEmit = Date.now(), generation = context.battleVersion;
      const meter = createFrameMeter();
      context.fpsLabel ??= createFpsLabel(context);
      resources.own(() => context.fpsLabel.hide());
      context.frame(
        resources,
        (now) => {
          if (generation !== context.battleVersion) {
            generation = context.battleVersion;
            meter.reset();
            lastEmit = now;
            context.fpsLabel.hide();
          }
          const value = meter.sample(now);
          if (now - lastEmit < config.intervalMs) return;
          lastEmit = now;
          context.fpsLabel.show("FPS: " + value, config.x, config.y);
          if (config.telemetry) send({ type: "FPS", data: value });
        },
        "fps"
      );
      return {
        configure(next) {
          config = next;
        }
      };
    }
  };

  // agent/features/gradient.js
  function listGradients(context) {
    return withString(context.native, "csv_client/color_gradients.csv", (name) => {
      const resource = context.native.ResourceManager__getCSV(name);
      if (!valid(resource)) return [];
      const table = resource.readPointer();
      if (!valid(table)) return [];
      const count = table.add(84).readS32();
      if (count < 0 || count > 512) throw new Error("Invalid gradient table length");
      const rows = table.add(72).readPointer();
      if (!valid(rows)) return [];
      const names2 = [];
      for (let i = 0; i < count; i++) {
        const row = rows.add(i * 8).readPointer();
        if (!valid(row)) continue;
        const value = readString(context.native.CSVRow__getName(row));
        if (value) names2.push(value);
      }
      return names2;
    });
  }
  var gradient = {
    query: listGradients,
    options: compatibleOptions({
      name: { default: "", valid: (value) => typeof value === "string" }
    }),
    create(context, resources, initial) {
      let config = initial, selected = null, selectedName = null, applying = false, lastWalk = 0;
      const originals = /* @__PURE__ */ new Map(), pending = /* @__PURE__ */ new Set(), hidden = /* @__PURE__ */ new Map();
      function remember(field, original) {
        if (originals.size >= 128 && !originals.has(field.toString())) return;
        if (fieldKind(context.base, field) !== "decorated") return;
        const text = readString(field.add(offsets.DecoratedTextField_text));
        if (originals.get(field.toString())?.text === text) return;
        originals.set(field.toString(), {
          text,
          gradient: original ?? field.add(offsets.DecoratedTextField_gradient).readPointer()
        });
      }
      function resolve() {
        if (selectedName === config.name && selected) return;
        selected = null;
        if (!config.name) return;
        const table = context.base.add(offsets.LogicDataTables_tableArray).add(offsets.GRADIENT_TABLE_INDEX * 8).readPointer();
        if (!valid(table)) return;
        const address = table.readPointer().add(offsets.LogicDataTable_findByName).readPointer();
        if (!valid(address)) return;
        const find = new NativeFunction(address, "pointer", ["pointer", "pointer", "pointer"]);
        const value = withString(context.native, config.name, (name) => find(table, name, ptr(0)));
        if (valid(value)) {
          selected = value;
          selectedName = config.name;
        }
      }
      function decorate(field, value, text) {
        if (text === null) return null;
        applying = true;
        try {
          return withString(
            context.native,
            text,
            (str) => context.native.Name_setupDecorated(field, str, value)
          );
        } finally {
          applying = false;
        }
      }
      function apply(restore = false) {
        if (applying) return;
        const requested = new Set(pending);
        pending.clear();
        if (!restore) resolve();
        const nodes = scene(context), byAddress = new Map(nodes.map((node) => [node.pointer.toString(), node]));
        for (const [address, record] of hidden)
          if (byAddress.get(address)?.text !== record.text) hidden.delete(address);
        for (const [address, record] of originals) {
          const node = byAddress.get(address);
          if (!node || node.kind !== "decorated" || node.text !== record.text) {
            originals.delete(address);
            continue;
          }
          const wanted = !restore && selected ? selected : record.gradient;
          if (!node.pointer.add(offsets.DecoratedTextField_gradient).readPointer().equals(wanted))
            decorate(node.pointer, wanted, node.text);
        }
        if (restore) {
          for (const [address, record] of hidden) {
            const node = byAddress.get(address);
            if (node?.text === record.text)
              node.pointer.add(offsets.DisplayObject_visible).writeU8(record.visible);
          }
          originals.clear();
          hidden.clear();
          pending.clear();
          return;
        }
        if (!selected) return;
        for (const node of nodes) {
          if (node.kind === "decorated") {
            remember(node.pointer);
            if (!node.pointer.add(offsets.DecoratedTextField_gradient).readPointer().equals(selected))
              decorate(node.pointer, selected, node.text);
          } else if (node.kind === "plain" && (requested.has(node.pointer.toString()) || node.text?.startsWith("\u2068"))) {
            const parent = node.pointer.add(offsets.DisplayObject_parent).readPointer();
            if (!valid(parent)) continue;
            const predicate = parent.readPointer().add(offsets.DisplayObject_isMovieClipSlot).readPointer();
            if (!valid(predicate) || !new NativeFunction(predicate, "int", ["pointer"])(parent))
              continue;
            const decorated = decorate(node.pointer, selected, node.text);
            if (!valid(decorated)) continue;
            remember(decorated, ptr(0));
            for (const duplicate of nodes) {
              if (duplicate.kind !== "decorated" || duplicate.pointer.equals(decorated) || duplicate.text !== node.text)
                continue;
              if (!duplicate.pointer.add(offsets.DisplayObject_parent).readPointer().equals(parent))
                continue;
              if (!hidden.has(duplicate.pointer.toString()))
                hidden.set(duplicate.pointer.toString(), {
                  text: duplicate.text,
                  visible: duplicate.pointer.add(offsets.DisplayObject_visible).readU8()
                });
              duplicate.pointer.add(offsets.DisplayObject_visible).writeU8(0);
            }
          }
        }
        pending.clear();
      }
      context.hook(resources, "Name_applyDecoration", {
        onEnter(args) {
          if (applying) return;
          this.field = args[0];
          this.original = args[2];
          remember(args[0], args[2]);
          resolve();
          if (selected) args[2] = selected;
        },
        onLeave() {
          if (this.field) remember(this.field, this.original);
        }
      });
      context.hook(resources, "TextField_setText", {
        onEnter(args) {
          if (!applying && readString(args[1])?.startsWith("\u2068")) pending.add(args[0].toString());
        }
      });
      context.frame(
        resources,
        (now) => {
          if (pending.size) apply();
          else if (!selected && config.name && now - lastWalk >= 250) {
            lastWalk = now;
            resolve();
            if (selected) apply();
          }
        },
        "gradient"
      );
      resources.own(() => apply(true));
      apply();
      return {
        configure(next) {
          config = next;
          selectedName = null;
          selected = null;
          apply();
        }
      };
    }
  };

  // agent/features/spectator.js
  function spectator(name) {
    return {
      options: compatibleOptions({ count: bounded(69, 0, 99999, true) }),
      create(context, resources, initial) {
        context.spectators.set(name, initial);
        resources.own(() => context.spectators.set(name, null));
        return {
          configure(next) {
            context.spectators.set(name, next);
          }
        };
      }
    };
  }
  var spec = spectator("spec");
  var brawltv = spectator("brawltv");

  // agent/features/ipgrabber.js
  function parseEndpoint(value) {
    const match = /^([a-f\d]{8}):([a-f\d]{1,4})$/i.exec(value);
    if (!match) return null;
    const octets = match[1].match(/../g).map((byte) => parseInt(byte, 16)).reverse(), port = parseInt(match[2], 16);
    return port > 0 && port <= 65535 ? { ip: octets.join("."), port } : null;
  }
  function publicIpv4(ip) {
    const octets = String(ip).split(".").map(Number);
    if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255))
      return false;
    const [a, b] = octets;
    return a !== 0 && a !== 127 && a !== 10 && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168) && !(a === 169 && b === 254) && a < 224;
  }
  function findEndpoint(text) {
    for (const line of text.split(/\r?\n/).slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 4 || fields[3] !== "01") continue;
      const endpoint = parseEndpoint(fields[2]);
      if (endpoint && publicIpv4(endpoint.ip) && endpoint.port !== 80 && endpoint.port !== 443)
        return `${endpoint.ip}:${endpoint.port}`;
    }
    return null;
  }
  var ipgrabber = {
    options: compatibleOptions({}),
    create(context, resources) {
      let timer = null;
      function scan() {
        try {
          const endpoint = findEndpoint(File.readAllText("/proc/self/net/tcp"));
          if (!endpoint) return;
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
          if (context.serverIP !== endpoint) {
            context.serverIP = endpoint;
            send({ type: "IP_CAPTURED", data: endpoint });
          }
        } catch (error) {
          context.log.error("endpoint scan", error);
        }
      }
      scan();
      if (!context.serverIP) timer = setInterval(scan, 1e3);
      resources.own(() => {
        if (timer !== null) clearInterval(timer);
      });
      return {};
    }
  };

  // agent/index.js
  var features = {
    aimbot,
    autododge,
    esp,
    spinner,
    killaura,
    camera,
    spray,
    pin,
    brawltv,
    spec,
    chatspam,
    fps,
    fpsunlock,
    gradient,
    holdshoot,
    speedhack,
    ipgrabber
  };
  var log = createLogger();
  var controller = new Controller(features, (resources) => openSession(resources, log));
  rpc.exports = createApi(controller, features, log);
})();
