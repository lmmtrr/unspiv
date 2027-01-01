import { RegisterEnginesExtensionsEngineRawTexture } from "@babylonjs/core/Engines/Extensions/engine.rawTexture.pure";
import { RegisterEnginesExtensionsEngineDynamicTexture } from "@babylonjs/core/Engines/Extensions/engine.dynamicTexture.pure";
import { RegisterEngineUniformBuffer } from "@babylonjs/core/Engines/Extensions/engine.uniformBuffer.pure";
import { RegisterStandardMaterial } from "@babylonjs/core/Materials/standardMaterial.pure";
import { RegisterEnginesExtensionsEngineAlpha } from "@babylonjs/core/Engines/Extensions/engine.alpha.pure";
import { RegisterEnginesExtensionsEngineAlphaToCoverage } from "@babylonjs/core/Engines/Extensions/engine.alphaToCoverage.pure";
import { RegisterEnginesExtensionsEngineReadTexture } from "@babylonjs/core/Engines/Extensions/engine.readTexture.pure";
import { RegisterEnginesExtensionsEngineCubeTexture } from "@babylonjs/core/Engines/Extensions/engine.cubeTexture.pure";
import { RegisterEnginesExtensionsEngineRenderTarget } from "@babylonjs/core/Engines/Extensions/engine.renderTarget.pure";
import { RegisterEnginesExtensionsEngineRenderTargetTexture } from "@babylonjs/core/Engines/Extensions/engine.renderTargetTexture.pure";
import { RegisterEnginesExtensionsEngineRenderTargetCube } from "@babylonjs/core/Engines/Extensions/engine.renderTargetCube.pure";
import { RegisterEnginePrefilteredCubeTexture } from "@babylonjs/core/Engines/Extensions/engine.prefilteredCubeTexture.pure";
import { RegisterAbstractEngineLoadingScreen } from "@babylonjs/core/Engines/AbstractEngine/abstractEngine.loadingScreen.pure";
import { RegisterAbstractEngineStates } from "@babylonjs/core/Engines/AbstractEngine/abstractEngine.states.pure";
import { RegisterAbstractEngineStencil } from "@babylonjs/core/Engines/AbstractEngine/abstractEngine.stencil.pure";
import { RegisterAbstractEngineTexture } from "@babylonjs/core/Engines/AbstractEngine/abstractEngine.texture.pure";
import { RegisterAbstractEngineLoadFile } from "@babylonjs/core/Engines/AbstractEngine/abstractEngine.loadFile.pure";
import { RegisterAbstractEngineTextureLoaders } from "@babylonjs/core/Engines/AbstractEngine/abstractEngine.textureLoaders.pure";
import { RegisterThinEngineScissor } from "@babylonjs/core/Engines/thinEngine.scissor.pure";
import { RegisterFileTools } from "@babylonjs/core/Misc/fileTools.pure";

let registered = false;

export function registerBabylonExtensions() {
  if (registered) return;
  registered = true;
  RegisterEnginesExtensionsEngineRawTexture();
  RegisterEnginesExtensionsEngineDynamicTexture();
  RegisterEngineUniformBuffer();
  RegisterStandardMaterial();
  RegisterEnginesExtensionsEngineAlpha();
  RegisterEnginesExtensionsEngineAlphaToCoverage();
  RegisterEnginesExtensionsEngineReadTexture();
  RegisterEnginesExtensionsEngineCubeTexture();
  RegisterEnginesExtensionsEngineRenderTarget();
  RegisterEnginesExtensionsEngineRenderTargetTexture();
  RegisterEnginesExtensionsEngineRenderTargetCube();
  RegisterEnginePrefilteredCubeTexture();
  RegisterAbstractEngineLoadingScreen();
  RegisterAbstractEngineStates();
  RegisterAbstractEngineStencil();
  RegisterAbstractEngineTexture();
  RegisterAbstractEngineLoadFile();
  RegisterAbstractEngineTextureLoaders();
  RegisterThinEngineScissor();
  RegisterFileTools();
}
