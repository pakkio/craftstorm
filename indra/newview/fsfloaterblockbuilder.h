/**
 * @file fsfloaterblockbuilder.h
 * @brief Craftstorm: build cubes, megacubes and spheres out of stacked prim blocks,
 *        coloured from an image, with a wireframe preview before anything is rezzed.
 */

#ifndef FS_FLOATER_BLOCKBUILDER_H
#define FS_FLOATER_BLOCKBUILDER_H

#include "llfloater.h"
#include "llimage.h"
#include "lluuid.h"
#include "v3math.h"
#include "v3dmath.h"
#include "v4color.h"
#include "lltimer.h"
#include "llvolume.h"

#include <set>
#include <vector>

class LLButton;
class LLCheckBoxCtrl;
class LLComboBox;
class LLLineEditor;
class LLSpinCtrl;
class LLTextBox;
class LLTextureCtrl;
class LLViewerFetchedTexture;
class LLViewerObject;

class FSFloaterBlockBuilder : public LLFloater
{
    friend class LLFloaterReg;

public:
    FSFloaterBlockBuilder(const LLSD& key);
    ~FSFloaterBlockBuilder() override;

    bool postBuild() override;
    void draw() override;
    void onClose(bool app_quitting) override;

    // Called from the world render pass: draws the wireframe preview if the floater wants one.
    static void renderPreview();

private:
    struct Block
    {
        LLVector3 offset;   // from the shape centre, metres, agent axes
        LLColor4  color;
        bool      surface;
    };

    enum EShape { SHAPE_BOX = 0, SHAPE_MEGACUBE = 1, SHAPE_SPHERE = 2, SHAPE_SURFACE = 3 };
    enum EBuildState { BUILD_IDLE, BUILD_SENDING, BUILD_WAITING, BUILD_COLORING, BUILD_LINKING };

    void onParamChanged();
    void onTextureChanged();
    void onCenterHere();
    void onBuild();
    void onUndo();
    void onFormulaPreset();
    void onSuggestSamples();
    bool surfaceCycles(double& cycles_x, double& cycles_y);
    void updateSampleWarning();
    void onUseSelectedObject();
    void onClearTemplate();

    void regenerate();
    void pollImage();
    bool sampleImage(F32 u, F32 v, LLColor4& color) const;
    void updateInfo();

    void pumpBuild();
    void sendOneBlock(const LLVector3& region_pos, F32 block_size);
    void collectBuiltObjects();
    void finishBuild();
    void pumpLinking();
    LLVector3 blockRegionPos(const Block& b) const;

    // UI
    LLComboBox*     mShapeCombo = nullptr;
    LLSpinCtrl*     mSizeX = nullptr;
    LLSpinCtrl*     mSizeY = nullptr;
    LLSpinCtrl*     mSizeZ = nullptr;
    LLSpinCtrl*     mMegaSize = nullptr;
    LLSpinCtrl*     mSamplesX = nullptr;
    LLSpinCtrl*     mSamplesY = nullptr;
    LLSpinCtrl*     mHeightLevels = nullptr;
    LLCheckBoxCtrl* mPoints = nullptr;
    LLTextBox*      mSampleWarning = nullptr;
    LLPanel*        mBoxPanel = nullptr;
    LLPanel*        mMegaPanel = nullptr;
    LLPanel*        mSpherePanel = nullptr;
    LLPanel*        mSurfacePanel = nullptr;
    LLSpinCtrl*     mRadius = nullptr;
    LLSpinCtrl*     mBlockSize = nullptr;
    LLSpinCtrl*     mLinkBatch = nullptr;
    LLSpinCtrl*     mRange = nullptr;
    LLComboBox*     mPresetCombo = nullptr;
    LLLineEditor*   mFormula = nullptr;
    LLTextBox*      mTemplateLabel = nullptr;
    LLCheckBoxCtrl* mHollow = nullptr;
    LLCheckBoxCtrl* mPreviewCheck = nullptr;
    LLCheckBoxCtrl* mUseImage = nullptr;
    LLCheckBoxCtrl* mAutoLink = nullptr;
    LLTextureCtrl*  mTextureCtrl = nullptr;
    LLButton*       mBuildBtn = nullptr;
    LLButton*       mUndoBtn = nullptr;
    LLTextBox*      mInfo = nullptr;

    // Block template: the shape of a prim the user selected (cube when none)
    bool            mHaveTemplate = false;
    LLVolumeParams  mTemplateParams;
    LLVector3       mTemplateScale;
    U8              mTemplateMaterial = 3;   // LL_MCODE_WOOD
    std::string     mTemplateName;
    bool            mFormulaError = false;

    // Shape
    std::vector<Block> mBlocks;
    LLVector3d         mCenterGlobal;
    bool               mHaveCenter = false;
    bool               mDirty = true;

    // Image used for colouring
    LLPointer<LLViewerFetchedTexture> mTexture;
    LLPointer<LLImageRaw>             mImage;
    LLUUID                            mImageId;

    // Build
    EBuildState                 mState = BUILD_IDLE;
    std::vector<LLVector3>      mBuildPositions;    // region coordinates
    std::vector<LLColor4>       mBuildColors;
    F32                         mBuildBlockSize = 0.5f;
    size_t                      mSendIndex = 0;
    LLTimer                     mWaitTimer;
    std::set<LLUUID>            mPreexisting;
    std::vector<LLUUID>         mColorQueue;
    std::vector<LLColor4>       mColorQueueColors;
    size_t                      mColorIndex = 0;
    std::vector<LLUUID>         mLastBuilt;
    size_t                      mLinkIndex = 0;
    size_t                      mLinkExpected = 0;
    bool                        mLinkSelected = false;
    LLTimer                     mLinkTimer;

    static FSFloaterBlockBuilder* sInstance;
};

#endif // FS_FLOATER_BLOCKBUILDER_H
